import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { createDb, type Db } from '../src/db/client';
import { iterations, issues, stepRuns } from '../src/db/schema';
import {
  appendStepRunEvent,
  createStepRun,
} from '../src/repositories/step-runs.repo';
import { recordQuestionAnswer } from '../src/repositories/question-answers.repo';
import { PipelineStep, StepRunStatus } from '@issue-resolver/shared';

const ITERATIONS_PATH = '/issue-resolver/api/v1/iterations';

const openApps: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

const NOW = '2026-12-25T00:00:00Z';

function seedIteration(db: Db): string {
  const iterationId = randomUUID();
  db.insert(issues)
    .values({
      id: 'issue-1',
      title: 'Задача с вопросами',
      pipeline_steps: [PipelineStep.refine],
      status: 'running',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(iterations)
    .values({
      id: iterationId,
      issue_id: 'issue-1',
      number: 1,
      steps: [PipelineStep.refine],
      status: 'running',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return iterationId;
}

async function seedRunWithQuestions(db: Db, iterationId: string) {
  const run = await createStepRun(db, {
    issueId: 'issue-1',
    iterationId,
    step: PipelineStep.refine,
    attempt: 1,
    context: '',
  });
  db.update(stepRuns)
    .set({ status: StepRunStatus.needs_input })
    .where(eq(stepRuns.id, run.id))
    .run();
  await appendStepRunEvent(db, run.id, {
    type: 'question',
    id: 'q-1',
    method: 'select',
    title: 'Какой подход?',
    options: ['a', 'b'],
  });
  await appendStepRunEvent(db, run.id, {
    type: 'question',
    id: `needs-input-${run.id}`,
    method: 'editor',
    title: 'Шаг refine ждёт вашего решения',
    message: 'итог',
  });
  return run.id;
}

interface StepRunBody {
  id: string;
  sessionId: string | null;
  questions: Array<{ id: string; method: string; title: string }>;
}

describe('GET /iterations/:id/step-runs — questions from the store', () => {
  it('отдаёт персистентные и синтетические needs-input вопросы', async () => {
    const db = createDb(':memory:');
    const iterationId = seedIteration(db);
    const runId = await seedRunWithQuestions(db, iterationId);
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${iterationId}/step-runs`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as StepRunBody[];
    expect(body).toHaveLength(1);
    expect(body[0].questions).toEqual([
      {
        type: 'question',
        id: 'q-1',
        method: 'select',
        title: 'Какой подход?',
        options: ['a', 'b'],
      },
      {
        type: 'question',
        id: `needs-input-${runId}`,
        method: 'editor',
        title: 'Шаг refine ждёт вашего решения',
        message: 'итог',
      },
    ]);
    expect(body[0].sessionId).toBe(`run.${runId}`);
  });

  it('вопросы живут без events-блоба', async () => {
    const db = createDb(':memory:');
    const iterationId = seedIteration(db);
    const runId = await seedRunWithQuestions(db, iterationId);
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${iterationId}/step-runs`,
    });

    const body = response.json() as StepRunBody[];
    expect(body[0].sessionId).toBe(`run.${runId}`);
    expect(body[0].questions.map((item) => item.id)).toEqual([
      'q-1',
      `needs-input-${runId}`,
    ]);
  });

  it('вопросы соседних итераций не смешиваются', async () => {
    const db = createDb(':memory:');
    const first = seedIteration(db);
    const second = randomUUID();
    db.insert(iterations)
      .values({
        id: second,
        issue_id: 'issue-1',
        number: 2,
        steps: [PipelineStep.refine],
        status: 'running',
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    await seedRunWithQuestions(db, first);
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${second}/step-runs`,
    });

    expect(response.json()).toEqual([]);
  });

  it('неизвестная итерация → 404', async () => {
    const app = buildApp(createDb(':memory:'));
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${randomUUID()}/step-runs`,
    });

    expect(response.statusCode).toBe(404);
  });
});

describe('GET /iterations/:id/question-answers — без изменений', () => {
  it('answered_ids по-прежнему читается из question_answers', async () => {
    const db = createDb(':memory:');
    const iterationId = seedIteration(db);
    await seedRunWithQuestions(db, iterationId);
    await recordQuestionAnswer(db, {
      iterationId,
      questionId: 'q-1',
      value: 'a',
    });
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${iterationId}/question-answers`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ answered_ids: ['q-1'] });
  });
});