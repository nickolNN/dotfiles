import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  PipelineStep,
  SessionNoticeLevel,
  SessionNoticeReason,
  type SessionQuestionEvent,
} from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { createDb, type Db } from '../src/db/client';
import { DDL } from '../src/db/ddl';
import {
  iterations,
  issues,
  questionAnswers,
  stepNotices,
  stepOutputs,
  stepQuestions,
  stepRuns,
} from '../src/db/schema';
import {
  appendStepRunEvent,
  createStepOutput,
  createStepRun,
  getStepRunWithLog,
  listStepRunsWithLog,
} from '../src/repositories/step-runs.repo';
import { listStepNotices } from '../src/repositories/step-notices.repo';

const NOW = '2026-12-25T00:00:00Z';

function seed(db: Db): { issueId: string; iterationId: string } {
  db.insert(issues)
    .values({
      id: 'issue-1',
      title: 'Задача',
      pipeline_steps: [PipelineStep.resolve],
      status: 'running',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(iterations)
    .values({
      id: 'iter-1',
      issue_id: 'issue-1',
      number: 1,
      steps: [PipelineStep.resolve],
      status: 'running',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return { issueId: 'issue-1', iterationId: 'iter-1' };
}

async function seedRun(
  db: Db,
  iterationId: string | null,
): Promise<string> {
  const run = await createStepRun(db, {
    issueId: 'issue-1',
    iterationId,
    step: PipelineStep.resolve,
    attempt: 1,
    context: '',
  });
  return run.id;
}

const question = (id: string): SessionQuestionEvent => ({
  type: 'question',
  id,
  method: 'select',
  title: 'Какой подход?',
  message: 'Выбери',
  options: ['a', 'b'],
  placeholder: 'подсказка',
  prefill: 'a',
});

describe('step_questions store', () => {
  it('question event persists the full payload with iteration_id', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);

    await appendStepRunEvent(db, runId, question('q-1'));

    const rows = db.select().from(stepQuestions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      step_run_id: runId,
      iteration_id: iterationId,
      question_id: 'q-1',
      method: 'select',
      title: 'Какой подход?',
      message: 'Выбери',
      options: ['a', 'b'],
      placeholder: 'подсказка',
      prefill: 'a',
    });
  });

  it('повторный question идемпотентен в store, блоб не пишется', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);

    await appendStepRunEvent(db, runId, question('q-1'));
    await appendStepRunEvent(db, runId, question('q-1'));

    expect(db.select().from(stepQuestions).all()).toHaveLength(1);
    const run = db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.id, runId))
      .get();
    expect(run).not.toHaveProperty('events');
  });

  it('синтетический needs-input вопрос сохраняется', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);

    await appendStepRunEvent(db, runId, {
      type: 'question',
      id: `needs-input-${runId}`,
      method: 'editor',
      title: 'Шаг ждёт вашего решения',
      message: 'итог',
    });

    const rows = db.select().from(stepQuestions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].question_id).toBe(`needs-input-${runId}`);
    expect(rows[0].method).toBe('editor');
    expect(rows[0].options).toBeNull();
  });

  it('issue-level прогон без итерации хранит вопрос с iteration_id = null', async () => {
    const db = createDb(':memory:');
    seed(db);
    const runId = await seedRun(db, null);

    await appendStepRunEvent(db, runId, question('q-devops'));

    const rows = db.select().from(stepQuestions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].iteration_id).toBeNull();
  });

  it('append в несуществующий прогон не падает и ничего не пишет', async () => {
    const db = createDb(':memory:');
    seed(db);

    await appendStepRunEvent(db, 'missing-run', question('q-x'));

    expect(db.select().from(stepQuestions).all()).toHaveLength(0);
  });

  it('listStepRunsWithLog и getStepRunWithLog отдают вопросы из store', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);
    await appendStepRunEvent(db, runId, question('q-1'));
    await appendStepRunEvent(db, runId, {
      type: 'question',
      id: `needs-input-${runId}`,
      method: 'editor',
      title: 'Шаг ждёт вашего решения',
    });

    const runs = await listStepRunsWithLog(db, iterationId);
    expect(runs).toHaveLength(1);
    expect(runs[0].questions).toEqual([
      question('q-1'),
      {
        type: 'question',
        id: `needs-input-${runId}`,
        method: 'editor',
        title: 'Шаг ждёт вашего решения',
      },
    ]);

    const single = await getStepRunWithLog(db, runId);
    expect(single?.questions).toEqual(runs[0].questions);
  });

  it('удаление прогона каскадно удаляет вопросы и notices', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);
    await appendStepRunEvent(db, runId, question('q-1'));
    await appendStepRunEvent(db, runId, {
      type: 'notice',
      level: SessionNoticeLevel.warning,
      message: 'внимание',
    });

    db.delete(stepRuns).where(eq(stepRuns.id, runId)).run();

    expect(db.select().from(stepQuestions).all()).toHaveLength(0);
    expect(db.select().from(stepNotices).all()).toHaveLength(0);
  });
});

describe('step_notices store', () => {
  it('notice из appendStepRunEvent персистится с level и reason', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);

    await appendStepRunEvent(db, runId, {
      type: 'notice',
      level: SessionNoticeLevel.warning,
      message: 'ответ оборван лимитом вывода модели (maxTokens)',
      reason: SessionNoticeReason.max_tokens,
    });

    expect(listStepNotices(db, runId)).toEqual([
      {
        type: 'notice',
        level: SessionNoticeLevel.warning,
        message: 'ответ оборван лимитом вывода модели (maxTokens)',
        reason: SessionNoticeReason.max_tokens,
      },
    ]);
  });

  it('createStepOutput персистит notices в step_notices', async () => {
    const db = createDb(':memory:');
    const { iterationId } = seed(db);
    const runId = await seedRun(db, iterationId);

    await createStepOutput(db, {
      stepRunId: runId,
      report: '',
      notices: [
        {
          type: 'notice',
          level: SessionNoticeLevel.warning,
          message: 'pr-шаг: ни один репозиторий не отмечен для MR',
        },
        {
          type: 'notice',
          level: SessionNoticeLevel.error,
          message: 'Публикация MR/ветки не удалась — boom',
        },
      ],
    });

    const notices = listStepNotices(db, runId);
    expect(notices).toHaveLength(2);
    expect(notices[0].level).toBe(SessionNoticeLevel.warning);
    expect(notices[1].level).toBe(SessionNoticeLevel.error);
    expect(notices[1].message).toContain('boom');
    const output = db
      .select()
      .from(stepOutputs)
      .all();
    expect(output[0]).not.toHaveProperty('events');
  });
});

function seedLegacy(file: string): void {
  const sqlite = new Database(file);
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(DDL);
  sqlite.exec('DROP TABLE step_questions');
  sqlite.exec('DROP TABLE step_notices');
  sqlite
    .prepare(
      `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
       VALUES ('issue-1', 'Задача', '["resolve"]', 'completed', ?, ?)`,
    )
    .run(NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO iterations (id, issue_id, number, steps, status, created_at, updated_at)
       VALUES ('iter-1', 'issue-1', 1, '["resolve"]', 'completed', ?, ?)`,
    )
    .run(NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO step_runs
         (id, issue_id, iteration_id, step, attempt, status, context, created_at, updated_at)
       VALUES ('run-1', 'issue-1', 'iter-1', 'resolve', 1, 'success', '', ?, ?)`,
    )
    .run(NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO question_answers
         (id, iteration_id, question_id, value, created_at, updated_at)
       VALUES ('ans-1', 'iter-1', 'q-old', 'ответ', ?, ?)`,
    )
    .run(NOW, NOW);
  sqlite.close();
}

function tableNames(file: string): string[] {
  const sqlite = new Database(file);
  try {
    return (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as { name: string }[]
    ).map((row) => row.name);
  } finally {
    sqlite.close();
  }
}

describe('legacy database upgrade', () => {
  it('legacy DB without the new tables gains them, question_answers intact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-step-questions-'));
    const file = join(dir, 'test.db');
    try {
      seedLegacy(file);
      expect(tableNames(file)).not.toContain('step_questions');
      expect(tableNames(file)).not.toContain('step_notices');

      const db = createDb(file);

      expect(tableNames(file)).toContain('step_questions');
      expect(tableNames(file)).toContain('step_notices');
      expect(
        db.select().from(questionAnswers).all().map((row) => row.question_id),
      ).toEqual(['q-old']);

      await appendStepRunEvent(db, 'run-1', question('q-new'));
      const runs = await listStepRunsWithLog(db, 'iter-1');
      expect(runs[0].questions).toEqual([question('q-new')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('повторный createDb идемпотентен: строки не дублируются', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-step-questions-'));
    const file = join(dir, 'test.db');
    try {
      seedLegacy(file);
      const first = createDb(file);
      await appendStepRunEvent(first, 'run-1', question('q-new'));

      const second = createDb(file);

      expect(second.select().from(stepQuestions).all()).toHaveLength(1);
      expect(second.select().from(questionAnswers).all()).toHaveLength(1);
      const runs = await listStepRunsWithLog(second, 'iter-1');
      expect(runs[0].questions).toEqual([question('q-new')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});