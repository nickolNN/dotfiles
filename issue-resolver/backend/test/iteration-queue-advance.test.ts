import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep } from '@issue-resolver/shared';
import { TaskStatus } from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';
import { FakePiRunner } from '../src/pi/runner';
import { runIssueIteration } from '../src/workflow/run-iteration.service';
import { resumePendingIterations } from '../src/workflow/iteration-queue';

const ISSUES = '/issue-resolver/api/v1/issues';
const ITERATIONS = '/issue-resolver/api/v1/iterations';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeEnv(): {
  db: Db;
  pi: FakePiRunner;
  app: ReturnType<typeof buildApp>;
} {
  const db = createDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'ir-queue-advance-'));
  const pi = new FakePiRunner();
  const app = buildApp(db, { pi, workspaceRoot: root });
  cleanups.push(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { db, pi, app };
}

function seedIssue(db: Db, status: TaskStatus = TaskStatus.completed): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  db.insert(issues)
    .values({
      id,
      title: 'Очередь черновиков',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status,
      created_at: now,
      updated_at: now,
    })
    .run();
  return id;
}

function seedIteration(
  db: Db,
  issueId: string,
  opts: { number: number; status: TaskStatus; steps?: PipelineStep[] },
): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  db.insert(iterations)
    .values({
      id,
      issue_id: issueId,
      number: opts.number,
      context: 'ctx',
      steps: opts.steps ?? ['resolve'],
      status: opts.status,
      created_at: now,
      updated_at: now,
    })
    .run();
  return id;
}

function statusOf(db: Db, iterationId: string): string | undefined {
  return db
    .select({ status: iterations.status })
    .from(iterations)
    .where(eq(iterations.id, iterationId))
    .get()?.status;
}

async function waitFor<T>(
  probe: () => T | undefined,
  timeoutMs = 4000,
  stepMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error('waitFor: таймаут ожидания условия');
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 30));

describe('POST /iterations/:id/queue — кто запускает поставленный в очередь черновик', () => {
  it('задача простаивает: queue запускает ту же итерацию, а не оставляет её pending', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db);
    seedIteration(db, issueId, { number: 1, status: TaskStatus.completed });
    const draftId = seedIteration(db, issueId, { number: 2, status: TaskStatus.draft });

    const res = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${draftId}/queue`,
    });
    expect(res.statusCode).toBe(200);

    await waitFor(() => (pi.calls.length >= 1 ? true : undefined));
    const finalStatus = await waitFor(() => {
      const status = statusOf(db, draftId);
      return status === TaskStatus.completed ? status : undefined;
    });
    expect(finalStatus).toBe(TaskStatus.completed);

    const numbers = db
      .select({ number: iterations.number })
      .from(iterations)
      .where(eq(iterations.issue_id, issueId))
      .all()
      .map((row) => row.number);
    expect(numbers).toEqual([1, 2]);
  });

  it('задача занята running-итерацией: queue только ставит в очередь, агентов нет', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.running);
    seedIteration(db, issueId, { number: 1, status: TaskStatus.running });
    const draftId = seedIteration(db, issueId, { number: 2, status: TaskStatus.draft });

    const res = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${draftId}/queue`,
    });

    expect(res.statusCode).toBe(200);
    await flush();
    expect(statusOf(db, draftId)).toBe(TaskStatus.pending);
    expect(pi.calls).toHaveLength(0);
  });

  it('задача занята preparing-итерацией: queue не запускает второй пайплайн', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.preparing);
    seedIteration(db, issueId, { number: 1, status: TaskStatus.preparing });
    const draftId = seedIteration(db, issueId, { number: 2, status: TaskStatus.draft });

    const res = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${draftId}/queue`,
    });

    expect(res.statusCode).toBe(200);
    await flush();
    expect(statusOf(db, draftId)).toBe(TaskStatus.pending);
    expect(pi.calls).toHaveLength(0);
  });

  it('повторный queue уже поставленной итерации не запускает её дважды', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.running);
    seedIteration(db, issueId, { number: 1, status: TaskStatus.running });
    const draftId = seedIteration(db, issueId, { number: 2, status: TaskStatus.draft });

    await app.inject({ method: 'POST', url: `${ITERATIONS}/${draftId}/queue` });
    const second = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${draftId}/queue`,
    });

    expect(second.statusCode).toBe(409);
    await flush();
    expect(pi.calls).toHaveLength(0);
  });

  it('abort зависшей running-итерации освобождает очередь: pending стартует', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.running);
    const stuckId = seedIteration(db, issueId, { number: 1, status: TaskStatus.running });
    const queuedId = seedIteration(db, issueId, { number: 2, status: TaskStatus.pending });

    const res = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${stuckId}/abort`,
    });
    expect(res.statusCode).toBe(200);

    const queuedStatus = await waitFor(() => {
      const status = statusOf(db, queuedId);
      return status === TaskStatus.completed ? status : undefined;
    });
    expect(queuedStatus).toBe(TaskStatus.completed);
    expect(statusOf(db, stuckId)).toBe(TaskStatus.cancelled);
    expect(pi.calls.some((call) => call.options?.iterationId === queuedId)).toBe(true);
    expect(pi.calls.some((call) => call.options?.iterationId === stuckId)).toBe(false);
  });

  it('задача с pending-итерацией и без running: GET списка не меняет очередь', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db);
    const pendingId = seedIteration(db, issueId, { number: 1, status: TaskStatus.pending });

    const res = await app.inject({ method: 'GET', url: `${ISSUES}/${issueId}/iterations` });

    expect(res.statusCode).toBe(200);
    await flush();
    expect(statusOf(db, pendingId)).toBe(TaskStatus.pending);
    expect(pi.calls).toHaveLength(0);
  });
});

describe('прерванная итерация не запускает пайплайн', () => {
  it('cancelled до старта: runIssueIteration не зовёт агентов и не оживляет статус', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.cancelled);
    const cancelledId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.cancelled,
    });

    const result = await runIssueIteration(db, app.iterationRunDeps, {
      issue: {
        id: issueId,
        title: 'Очередь черновиков',
        pipelineSteps: ['resolve'],
        description: '',
        desiredResult: 'md',
        jiraIssueUrl: null,
      },
      iteration: {
        id: cancelledId,
        issueId,
        number: 1,
        context: 'ctx',
        steps: ['resolve'],
      },
      repositories: [],
      repoWorkspaces: [],
    });

    await flush();
    expect(result.iterationStatus).toBe(TaskStatus.cancelled);
    expect(statusOf(db, cancelledId)).toBe(TaskStatus.cancelled);
    expect(pi.calls).toHaveLength(0);
  });
});

describe('resumePendingIterations — очередь после рестарта', () => {
  it('pending без running стартует сама, новых итераций не появляется', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.pending);
    seedIteration(db, issueId, { number: 1, status: TaskStatus.completed });
    const queuedId = seedIteration(db, issueId, { number: 2, status: TaskStatus.pending });

    await resumePendingIterations(db, app.iterationRunDeps);

    const status = await waitFor(() => {
      const current = statusOf(db, queuedId);
      return current === TaskStatus.completed ? current : undefined;
    });
    expect(status).toBe(TaskStatus.completed);
    expect(pi.calls.some((call) => call.options?.iterationId === queuedId)).toBe(true);
    const numbers = db
      .select({ number: iterations.number })
      .from(iterations)
      .where(eq(iterations.issue_id, issueId))
      .all()
      .map((row) => row.number);
    expect(numbers).toEqual([1, 2]);
  });

  it('занятая задача не трогается: pending ждёт свою running-итерацию', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db, TaskStatus.running);
    seedIteration(db, issueId, { number: 1, status: TaskStatus.running });
    const queuedId = seedIteration(db, issueId, { number: 2, status: TaskStatus.pending });

    await resumePendingIterations(db, app.iterationRunDeps);

    await flush();
    expect(statusOf(db, queuedId)).toBe(TaskStatus.pending);
    expect(pi.calls).toHaveLength(0);
  });

  it('черновик без pending остаётся черновиком — рестарт не решает за пользователя', async () => {
    const { db, pi, app } = makeEnv();
    const issueId = seedIssue(db);
    const draftId = seedIteration(db, issueId, { number: 1, status: TaskStatus.draft });

    await resumePendingIterations(db, app.iterationRunDeps);

    await flush();
    expect(statusOf(db, draftId)).toBe(TaskStatus.draft);
    expect(pi.calls).toHaveLength(0);
  });
});
