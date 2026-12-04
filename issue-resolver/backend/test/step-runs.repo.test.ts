import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PipelineStep, SessionEvent, SessionStats } from '@issue-resolver/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { DDL } from '../src/db/ddl';
import { runMigrations } from '../src/db/migrations';
import * as schema from '../src/db/schema';
import { issues, iterations, stepOutputs, stepRuns } from '../src/db/schema';
import { isTruncationMarker } from '../src/pi/session-events-cap';
import {
  appendStepRunEvent,
  countStepRunsForIssueStep,
  createStepOutput,
  createStepRun,
  getLatestDevopsRun,
  getLatestSyntheticDevopsRun,
  getStepRun,
  listOpenStepRunsByIssueContext,
  listStepRunsByIssue,
  listStepRunsByIteration,
  listStepRunsWithLog,
  updateStepRun,
} from '../src/repositories/step-runs.repo';
import { StepRunStatus, SyntheticDevopsContext } from '@issue-resolver/shared';

function makeDb(): Db {
  return createDb(':memory:');
}

function seedIteration(db: Db, steps: PipelineStep[] = ['resolve', 'review', 'test']): string {
  const now = new Date().toISOString();
  const issueId = randomUUID();
  const iterationId = randomUUID();

  db.insert(issues)
    .values({
      id: issueId,
      title: 'Тестовая задача',
      jira_issue_url: null,
      pipeline_steps: steps,
      container_name: null,
      status: 'pending',
      created_at: now,
      updated_at: now,
    })
    .run();

  db.insert(iterations)
    .values({
      id: iterationId,
      issue_id: issueId,
      number: 1,
      context: 'seed',
      steps,
      status: 'pending',
      created_at: now,
      updated_at: now,
    })
    .run();

  return iterationId;
}

describe('createStepRun', () => {
  it('создаёт run со status pending, feedback null, и он реально лежит в БД', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);

    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'исправить баг',
    });

    expect(run.id).toBeTruthy();
    expect(run.iteration_id).toBe(iterationId);
    expect(run.step).toBe('resolve');
    expect(run.attempt).toBe(1);
    expect(run.status).toBe('pending');
    expect(run.feedback).toBeNull();
    expect(run.context).toBe('исправить баг');
    expect(run.created_at).toBe(run.updated_at);

    const stored = db.select().from(stepRuns).where(eq(stepRuns.id, run.id)).get();
    expect(stored).toBeDefined();
    expect(stored?.status).toBe('pending');
    expect(stored?.feedback).toBeNull();
    expect(stored?.context).toBe('исправить баг');
  });
});

describe('listStepRunsByIteration', () => {
  it('шаги в хронологическом порядке (created_at ASC) с тайбрейком по id', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);

    const step1 = await createStepRun(db, { iterationId, step: 'resolve', attempt: 1, context: 'r1' });
    await delay(5);
    const step2 = await createStepRun(db, { iterationId, step: 'review', attempt: 1, context: 'v1' });
    await delay(5);
    const step3 = await createStepRun(db, { iterationId, step: 'resolve', attempt: 2, context: 'r2' });
    await delay(5);
    const step4 = await createStepRun(db, { iterationId, step: 'test', attempt: 1, context: 't1' });

    const list = await listStepRunsByIteration(db, iterationId);

    expect(list.map((run) => run.id)).toEqual([
      step1.id,
      step2.id,
      step3.id,
      step4.id,
    ]);
  });

  it('пустая итерация → пустой массив', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);

    expect(await listStepRunsByIteration(db, iterationId)).toEqual([]);
  });
});

describe('updateStepRun', () => {
  it('обновляет status и feedback, затем status без затирания feedback', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'review',
      attempt: 1,
      context: 'ctx',
    });

    const updated = await updateStepRun(db, run.id, {
      status: StepRunStatus.success,
      feedback: 'выглядит хорошо',
    });

    expect(updated.status).toBe('success');
    expect(updated.feedback).toBe('выглядит хорошо');

    const again = await updateStepRun(db, run.id, { status: StepRunStatus.running });

    expect(again.status).toBe('running');
    expect(again.feedback).toBe('выглядит хорошо');

    const stored = db.select().from(stepRuns).where(eq(stepRuns.id, run.id)).get();
    expect(stored?.status).toBe('running');
    expect(stored?.feedback).toBe('выглядит хорошо');
  });
});

describe('getStepRun', () => {
  it('несуществующий id → null', async () => {
    const db = makeDb();

    expect(await getStepRun(db, randomUUID())).toBeNull();
  });

  it('существующий id → строка', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    const found = await getStepRun(db, run.id);
    expect(found?.id).toBe(run.id);
  });
});

describe('createStepOutput', () => {
  it('пишет step_run_id, отдаёт StepOutput и запрещает дубль по stepRunId', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'test',
      attempt: 1,
      context: 'ctx',
    });

    const report = JSON.stringify({ status: 'pass', summary: 'всё зелёное' });
    const output = await createStepOutput(db, { stepRunId: run.id, report });

    expect(output.id).toBeTruthy();
    expect(output.step_run_id).toBe(run.id);
    expect(output.report).toBe(report);
    expect(output.screenshots_dir).toBeNull();
    expect(output.stdout).toBe('');
    expect(output.stderr).toBe('');

    const stored = db.select().from(stepOutputs).where(eq(stepOutputs.id, output.id)).get();
    expect(stored?.step_run_id).toBe(run.id);
    expect(stored?.report).toBe(report);

    await expect(
      createStepOutput(db, { stepRunId: run.id, report: '{}' }),
    ).rejects.toThrow();
  });

  it('screenshotsDir сохраняется, когда передан', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'test',
      attempt: 1,
      context: 'ctx',
    });

    const output = await createStepOutput(db, {
      stepRunId: run.id,
      report: '{}',
      screenshotsDir: '/tmp/shots',
    });

    expect(output.screenshots_dir).toBe('/tmp/shots');
  });

  it('сохраняет stdout/stderr (по умолчанию пустые строки)', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    const output = await createStepOutput(db, {
      stepRunId: run.id,
      report: '{}',
      stdout: 'сырой stdout',
      stderr: 'сырой stderr',
    });

    expect(output.stdout).toBe('сырой stdout');
    expect(output.stderr).toBe('сырой stderr');

    const stored = db
      .select()
      .from(stepOutputs)
      .where(eq(stepOutputs.id, output.id))
      .get();
    expect(stored?.stdout).toBe('сырой stdout');
    expect(stored?.stderr).toBe('сырой stderr');
  });

  it('сохраняет events (JSON-массив), а битый JSON деградирует до []', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    const events: SessionEvent[] = [
      { type: 'text', text: 'hello' },
      {
        type: 'tool_use',
        toolCallId: 'c1',
        toolName: 'bash',
        args: { command: 'pwd' },
      },
      {
        type: 'tool_result',
        toolCallId: 'c1',
        toolName: 'bash',
        isError: false,
        durationMs: 1,
        resultText: '/workspace',
      },
    ];
    const output = await createStepOutput(db, {
      stepRunId: run.id,
      report: '{}',
      events,
    });

    expect(output.events).toEqual(events);
    const stored = db
      .select()
      .from(stepOutputs)
      .where(eq(stepOutputs.id, output.id))
      .get();
    expect(JSON.parse(stored?.events ?? '[]')).toEqual(events);

    db.update(stepOutputs)
      .set({ events: '{not-json' })
      .where(eq(stepOutputs.id, output.id))
      .run();
    const rows = await listStepRunsWithLog(db, iterationId);
    expect(rows[0].events).toEqual([]);
  });

  it('сохраняет stats (JSON) и отдаёт их обратно в StepRunWithLog', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    const stats: SessionStats = {
      sessionId: 's1',
      userMessages: 2,
      assistantMessages: 2,
      toolCalls: 3,
      toolResults: 3,
      totalMessages: 7,
      tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, total: 18 },
      cost: 0.5,
      contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 },
    };
    const output = await createStepOutput(db, {
      stepRunId: run.id,
      report: '{}',
      stats,
    });

    expect(output.stats).toEqual(stats);
    const stored = db
      .select()
      .from(stepOutputs)
      .where(eq(stepOutputs.id, output.id))
      .get();
    expect(stored?.stats).toBe(JSON.stringify(stats));

    const rows = await listStepRunsWithLog(db, iterationId);
    expect(rows[0].stats).toEqual(stats);
  });

  it('stats по умолчанию NULL → null в StepRunWithLog', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    await createStepOutput(db, { stepRunId: run.id, report: '{}' });

    const rows = await listStepRunsWithLog(db, iterationId);
    expect(rows[0].stats).toBeNull();
  });

  it('битый JSON stats не роняет список — отдаётся null', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });
    const output = await createStepOutput(db, { stepRunId: run.id, report: '{}' });

    db.update(stepOutputs)
      .set({ stats: '{not-json' })
      .where(eq(stepOutputs.id, output.id))
      .run();

    const rows = await listStepRunsWithLog(db, iterationId);
    expect(rows[0].stats).toBeNull();
  });
});

describe('appendStepRunEvent', () => {
  const questionEvent: SessionEvent = {
    type: 'question',
    id: 'q1',
    method: 'select',
    title: 'Выбор?',
  };
  const answeredEvent: SessionEvent = {
    type: 'question_answered',
    questionId: 'q1',
    answer: 'A',
  };

  it('дозаписывает события по одному, сохраняя порядок', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    await appendStepRunEvent(db, run.id, questionEvent);
    await appendStepRunEvent(db, run.id, answeredEvent);

    const stored = db.select().from(stepRuns).where(eq(stepRuns.id, run.id)).get();
    expect(stored?.events).toEqual([questionEvent, answeredEvent]);
  });

  it('до output-строки события отдаются в StepRunWithLog.events (переживают reload)', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    await appendStepRunEvent(db, run.id, questionEvent);

    const rows = await listStepRunsWithLog(db, iterationId);
    expect(rows[0].report).toBeNull();
    expect(rows[0].events).toEqual([questionEvent]);
  });

  it('полный набор output-строки имеет приоритет над дозалитыми событиями', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'ctx',
    });

    await appendStepRunEvent(db, run.id, questionEvent);
    const fullEvents: SessionEvent[] = [
      { type: 'text', text: 'готово' },
      questionEvent,
      answeredEvent,
    ];
    await createStepOutput(db, {
      stepRunId: run.id,
      report: '{}',
      events: fullEvents,
    });

    const rows = await listStepRunsWithLog(db, iterationId);
    expect(rows[0].events).toEqual(fullEvents);
  });

  it('несуществующий прогон — no-op без исключения', async () => {
    const db = makeDb();
    await expect(
      appendStepRunEvent(db, randomUUID(), questionEvent),
    ).resolves.toBeUndefined();
  });
});

describe('listStepRunsWithLog', () => {
  it('join: шаг с output → stdout/stderr/report заполнены, порядок хронологический', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);

    const resolve1 = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'r1',
    });
    await delay(2);
    const review = await createStepRun(db, {
      iterationId,
      step: 'review',
      attempt: 1,
      context: 'v',
    });
    await delay(2);
    const resolve2 = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 2,
      context: 'r2',
    });

    await createStepOutput(db, {
      stepRunId: resolve1.id,
      report: '{"status":"pass"}',
      stdout: 'resolve out',
      stderr: '',
    });
    await createStepOutput(db, {
      stepRunId: review.id,
      report: '{"status":"fail"}',
      stdout: 'review out',
      stderr: 'review err',
      screenshotsDir: '/tmp/shots',
    });

    const rows = await listStepRunsWithLog(db, iterationId);

    expect(rows.map((row) => row.id)).toEqual([
      resolve1.id,
      review.id,
      resolve2.id,
    ]);
    expect(rows[0]).toMatchObject({
      stdout: 'resolve out',
      stderr: '',
      report: '{"status":"pass"}',
      screenshots_dir: null,
    });
    expect(rows[1]).toMatchObject({
      stdout: 'review out',
      stderr: 'review err',
      report: '{"status":"fail"}',
      screenshots_dir: '/tmp/shots',
    });
    expect(rows[2]).toMatchObject({
      stdout: '',
      stderr: '',
      report: null,
      screenshots_dir: null,
    });
    expect(resolve2.id).toBe(rows[2].id);
  });

  it('пустая итерация → пустой массив', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);

    expect(await listStepRunsWithLog(db, iterationId)).toEqual([]);
  });
});

describe('ensureStepRunIssueColumn (миграция)', () => {
  it('пересобирает legacy step_runs: issue_id из итерации, iteration_id nullable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-step-run-'));
    const file = join(dir, 'legacy.db');
    try {
      createDb(file);
      const seed = new Database(file);
      seed.pragma('foreign_keys = ON');
      seed
        .prepare(
          "INSERT INTO issues (id, title, description, desired_result, pipeline_steps, status, created_at, updated_at) VALUES ('i1', 'task', '', 'md', '[]', 'completed', '2026-01-01', '2026-01-01')",
        )
        .run();
      seed
        .prepare(
          "INSERT INTO iterations (id, issue_id, number, context, steps, status, created_at, updated_at) VALUES ('it1', 'i1', 1, '', '[]', 'completed', '2026-01-01', '2026-01-01')",
        )
        .run();

      seed.pragma('foreign_keys = OFF');
      seed.exec(`
        CREATE TABLE step_runs_legacy (
          id TEXT PRIMARY KEY,
          iteration_id TEXT NOT NULL,
          step TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          status TEXT NOT NULL,
          context TEXT NOT NULL,
          feedback TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO step_runs_legacy (id, iteration_id, step, attempt, status, context, created_at, updated_at)
          VALUES ('r1', 'it1', 'resolve', 1, 'pending', '', '2026-01-01', '2026-01-01');
        DROP TABLE step_runs;
        ALTER TABLE step_runs_legacy RENAME TO step_runs;
      `);
      seed.close();

      createDb(file);
      createDb(file);

      const check = new Database(file);
      check.pragma('foreign_keys = ON');
      const columns = new Map(
        (check.pragma('table_info(step_runs)') as { name: string; notnull: number }[]).map(
          (column) => [column.name, column.notnull],
        ),
      );
      const migrated = check
        .prepare(
          "SELECT issue_id, iteration_id, events FROM step_runs WHERE id = 'r1'",
        )
        .get() as { issue_id: string; iteration_id: string | null; events: string };

      check
        .prepare(
          "INSERT INTO step_runs (id, issue_id, iteration_id, step, attempt, status, context, created_at, updated_at) VALUES ('r2', 'i1', NULL, 'report', 1, 'pending', '', '2026-01-01', '2026-01-01')",
        )
        .run();
      const reportRun = check
        .prepare("SELECT iteration_id FROM step_runs WHERE id = 'r2'")
        .get() as { iteration_id: string | null };
      check.close();

      expect(columns.get('issue_id')).toBe(1);
      expect(columns.get('iteration_id')).toBe(0);
      expect(migrated.issue_id).toBe('i1');
      expect(migrated.events).toBe('[]');
      expect(reportRun.iteration_id).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ensureStepOutputColumns (миграция)', () => {
  it('добавляет stdout/stderr в legacy step_outputs и идемпотентна', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-step-output-'));
    const file = join(dir, 'legacy.db');
    try {
      const raw = new Database(file);
      raw.exec(`
        CREATE TABLE step_outputs (
          id TEXT PRIMARY KEY,
          step_run_id TEXT NOT NULL UNIQUE,
          report TEXT NOT NULL,
          screenshots_dir TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      raw.close();

      createDb(file);
      createDb(file);

      const check = new Database(file);
      const columns = (
        check.pragma('table_info(step_outputs)') as { name: string }[]
      ).map((column) => column.name);
      check.close();

      expect(columns).toContain('stdout');
      expect(columns).toContain('stderr');
      expect(columns).toContain('events');
      expect(columns).toContain('stats');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('appendStepRunEvent — бюджет лога', () => {
  it('длинный лог усечён при записи, маркер один', async () => {
    const db = makeDb();
    const iterationId = seedIteration(db);
    const run = await createStepRun(db, {
      iterationId,
      step: 'resolve',
      attempt: 1,
      context: 'seed',
    });

    for (let index = 0; index < 40; index += 1) {
      await appendStepRunEvent(db, run.id, {
        type: 'text',
        text: `${index}:`.padEnd(100_000, 'x'),
      });
    }

    const stored = db.select().from(stepRuns).where(eq(stepRuns.id, run.id)).get();
    const events = (stored?.events ?? []) as SessionEvent[];
    const bytes = events.reduce(
      (sum, event) => sum + JSON.stringify(event).length + 1,
      0,
    );

    expect(bytes).toBeLessThanOrEqual(2_000_000 + 10_000);
    expect(events.filter(isTruncationMarker)).toHaveLength(1);
    expect(JSON.stringify(events.at(-1))).toContain('39:');
  });
});

function seedIssueOnly(db: Db): string {
  const now = new Date().toISOString();
  const issueId = randomUUID();

  db.insert(issues)
    .values({
      id: issueId,
      title: 'Задача для синтетических маркеров',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: now,
      updated_at: now,
    })
    .run();

  return issueId;
}

function tracedDb(file: string, trace: string[]): Db {
  const sqlite = new Database(file, {
    verbose: (message?: unknown) => {
      trace.push(String(message));
    },
  });
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(DDL);
  runMigrations(sqlite);
  return drizzle(sqlite, { schema });
}

describe('countStepRunsForIssueStep — номер попытки без чтения транскрипта', () => {
  const blobEvents = Array.from({ length: 400 }, (_unused, index) => ({
    type: 'text' as const,
    text: `e${index}`.padEnd(256, 'x'),
  }));

  it('считает строки шага задачи, старый путь читает events, новый — нет', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-step-count-'));
    const trace: string[] = [];
    const db = tracedDb(join(dir, 'trace.db'), trace);
    const issueId = seedIssueOnly(db);
    const otherIssueId = seedIssueOnly(db);
    const withBlob = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 1,
      context: SyntheticDevopsContext.repos_edited,
    });
    await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 2,
      context: SyntheticDevopsContext.dev_server_restart,
    });
    await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'report',
      attempt: 1,
      context: 'manual',
    });
    await createStepRun(db, {
      issueId: otherIssueId,
      iterationId: null,
      step: 'devops',
      attempt: 1,
      context: 'manual',
    });
    db.update(stepRuns)
      .set({ events: blobEvents })
      .where(eq(stepRuns.id, withBlob.id))
      .run();

    let mark = trace.length;
    await listStepRunsByIssue(db, issueId);
    const oldPath = trace.slice(mark).join('\n');
    expect(oldPath).toContain('"events"');

    mark = trace.length;
    const counted = await countStepRunsForIssueStep(db, issueId, 'devops');
    const newPath = trace.slice(mark).join('\n');

    expect(counted).toBe(2);
    expect(typeof counted).toBe('number');
    expect(newPath).toMatch(/count\(/);
    expect(newPath).not.toContain('"events"');
    expect(await countStepRunsForIssueStep(db, issueId, 'review')).toBe(0);
    expect(await countStepRunsForIssueStep(db, otherIssueId, 'devops')).toBe(1);

    rmSync(dir, { recursive: true, force: true });
  });

  it('не отсекает по context и iteration_id: арифметика попытки та же', async () => {
    const db = makeDb();
    const issueId = seedIssueOnly(db);
    const iterationId = randomUUID();
    const now = new Date().toISOString();
    db.insert(iterations)
      .values({
        id: iterationId,
        issue_id: issueId,
        number: 1,
        context: 'seed',
        steps: ['resolve'],
        status: 'pending',
        created_at: now,
        updated_at: now,
      })
      .run();
    await createStepRun(db, {
      issueId,
      iterationId,
      step: 'devops',
      attempt: 1,
      context: 'manual',
    });
    await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 1,
      context: SyntheticDevopsContext.repos_edited,
    });
    await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 2,
      context: 'manual',
    });

    expect(await countStepRunsForIssueStep(db, issueId, 'devops')).toBe(3);
  });
});

describe('listOpenStepRunsByIssueContext — закрытие маркеров без транскрипта', () => {
  it('отдаёт id, context, status только незакрытых строк своего контекста', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-open-runs-'));
    const trace: string[] = [];
    const db = tracedDb(join(dir, 'trace.db'), trace);
    const issueId = seedIssueOnly(db);
    const open = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 1,
      context: SyntheticDevopsContext.repos_edited,
    });
    const closed = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 2,
      context: SyntheticDevopsContext.repos_edited,
    });
    await updateStepRun(db, closed.id, { status: StepRunStatus.success });
    const otherContext = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 3,
      context: SyntheticDevopsContext.dev_server_restart,
    });
    db.update(stepRuns)
      .set({
        events: Array.from({ length: 200 }, (_unused, index) => ({
          type: 'text' as const,
          text: `x${index}`.padEnd(256, 'x'),
        })),
      })
      .where(eq(stepRuns.id, open.id))
      .run();

    const mark = trace.length;
    const rows = await listOpenStepRunsByIssueContext(
      db,
      issueId,
      SyntheticDevopsContext.repos_edited,
    );
    const path = trace.slice(mark).join('\n');

    expect(rows.map((row) => row.id)).toEqual([open.id]);
    expect(rows[0]).toEqual({
      id: open.id,
      context: SyntheticDevopsContext.repos_edited,
      status: StepRunStatus.pending,
    });
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      'context',
      'id',
      'status',
    ]);
    expect(path).not.toContain('"events"');
    expect(
      (await getStepRun(db, otherContext.id))?.status,
    ).toBe(StepRunStatus.pending);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe('getLatestSyntheticDevopsRun и getLatestDevopsRun не пересекаются', () => {
  it('синтетическая функция не отдаёт реальный прогон, даже когда тот новее маркера', async () => {
    const db = makeDb();
    const issueId = seedIssueOnly(db);
    const marker = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 1,
      context: SyntheticDevopsContext.repos_edited,
    });
    await appendStepRunEvent(db, marker.id, {
      type: 'text',
      text: 'x'.padEnd(50_000, 'log'),
    });
    await updateStepRun(db, marker.id, {
      status: StepRunStatus.failed,
      feedback: 'git clone --bare timed out',
    });
    await delay(5);
    const real = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 2,
      context: 'post-prepare',
    });
    await updateStepRun(db, real.id, { status: StepRunStatus.success });

    expect(await getLatestSyntheticDevopsRun(db, issueId)).toEqual({
      context: SyntheticDevopsContext.repos_edited,
      status: StepRunStatus.failed,
      feedback: 'git clone --bare timed out',
      updated_at: marker.updated_at,
    });
    expect(await getLatestDevopsRun(db, issueId)).toMatchObject({
      id: real.id,
      context: 'post-prepare',
    });
  });

  it('getLatestDevopsRun не отдаёт синтетическую строку, даже когда она новее прогона', async () => {
    const db = makeDb();
    const issueId = seedIssueOnly(db);
    const real = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 1,
      context: 'manual',
    });
    await updateStepRun(db, real.id, { status: StepRunStatus.success });
    await delay(5);
    const marker = await createStepRun(db, {
      issueId,
      iterationId: null,
      step: 'devops',
      attempt: 2,
      context: SyntheticDevopsContext.dev_server_restart,
    });
    await updateStepRun(db, marker.id, {
      status: StepRunStatus.failed,
      feedback: 'Нет свободных dev-портов',
    });

    expect(await getLatestDevopsRun(db, issueId)).toMatchObject({
      id: real.id,
      context: 'manual',
    });
    expect(await getLatestSyntheticDevopsRun(db, issueId)).toMatchObject({
      context: SyntheticDevopsContext.dev_server_restart,
      feedback: 'Нет свободных dev-портов',
    });
  });
});
