import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StepExecutionResult } from '@issue-resolver/shared';
import {
  PipelineStep,
  StepReportStatus,
  StepRunStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { reconcileInterruptedRuns } from '../src/db/reconcile';
import { issues, iterations, stepRuns } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakeMrClient } from '../src/pr/mr';
import {
  FakePiRunner,
  type PiRunner,
  type PiRunOptions,
} from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { InMemorySseHub } from '../src/sse/hub';
import type { IterationRunDeps } from '../src/workflow/service-contracts';
import {
  resumeOrphanedIterations,
  resumePendingIterations,
} from '../src/workflow/iteration-queue';
import { resumeOrphanedManagerRuns } from '../src/workflow/manager-recovery';
import { runManagerAgent } from '../src/workflow/manager-run';
import {
  markManagerRunActive,
  unmarkManagerRunActive,
} from '../src/workflow/manager-run/tracking';

vi.mock('../src/workflow/manager-run', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/workflow/manager-run')>();
  return { ...actual, runManagerAgent: vi.fn(actual.runManagerAgent) };
});

const NOW = '2026-06-01T00:00:00.000Z';
const ITERATIONS = '/issue-resolver/api/v1/iterations';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const pass = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: `${step} ok` },
  stdout: '',
  stderr: '',
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-boot-recovery-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeDeps(pi: PiRunner): IterationRunDeps {
  return {
    container: new FakeContainerController(),
    git: new FakeGitService(),
    mr: new FakeMrClient(),
    pi,
    sse: new InMemorySseHub(),
    control: new InMemoryStepSessionRegistry(),
    workspaceRoot: tempRoot(),
  };
}

function seedIssue(db: Db, steps: PipelineStep[]): string {
  const id = randomUUID();
  db.insert(issues)
    .values({
      id,
      title: 'Восстановление после рестарта',
      jira_issue_url: null,
      pipeline_steps: steps,
      container_name: null,
      status: TaskStatus.running,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function seedIteration(
  db: Db,
  issueId: string,
  opts: { number: number; status: TaskStatus; steps: PipelineStep[] },
): string {
  const id = randomUUID();
  db.insert(iterations)
    .values({
      id,
      issue_id: issueId,
      number: opts.number,
      context: 'ctx',
      steps: opts.steps,
      status: opts.status,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function seedStepRun(
  db: Db,
  issueId: string,
  iterationId: string | null,
  step: PipelineStep,
  attempt: number,
  status: StepRunStatus,
): string {
  const id = randomUUID();
  db.insert(stepRuns)
    .values({
      id,
      issue_id: issueId,
      iteration_id: iterationId,
      step,
      attempt,
      status,
      context: 'ctx',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function runsOf(db: Db, iterationId: string) {
  return db
    .select()
    .from(stepRuns)
    .where(eq(stepRuns.iteration_id, iterationId))
    .all();
}

function managerRunsOf(db: Db, issueId: string) {
  return db
    .select()
    .from(stepRuns)
    .where(
      and(
        eq(stepRuns.issue_id, issueId),
        eq(stepRuns.step, PipelineStep.manager),
      ),
    )
    .all();
}

function iterationStatus(db: Db, iterationId: string): string | undefined {
  return db
    .select({ status: iterations.status })
    .from(iterations)
    .where(eq(iterations.id, iterationId))
    .get()?.status;
}

function issueStatus(db: Db, issueId: string): string | undefined {
  return db
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.id, issueId))
    .get()?.status;
}

function stepCalls(pi: FakePiRunner, iterationId: string) {
  return pi.calls.filter(
    (call) =>
      call.options?.iterationId === iterationId &&
      !call.options?.stepRunId?.endsWith('.manager'),
  );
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
  new Promise((resolve) => setTimeout(resolve, 50));

class HangingPiRunner implements PiRunner {
  calls = 0;

  run(
    _containerName: string,
    _prompt: string,
    _options?: PiRunOptions,
  ): Promise<StepExecutionResult> {
    this.calls += 1;
    return new Promise(() => undefined);
  }
}

describe('resumeOrphanedIterations — восстановление после рестарта', () => {
  it('прерванный running-шаг → failed с process restarted, resume с того же шага', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve, PipelineStep.review];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.running,
      steps,
    });
    const orphanRunId = seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.running,
    );
    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.resolve));
    pi.enqueue(pass(PipelineStep.review));
    const deps = makeDeps(pi);

    await resumeOrphanedIterations(db, deps);

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    expect(issueStatus(db, issueId)).toBe(TaskStatus.completed);

    const orphan = db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.id, orphanRunId))
      .get();
    expect(orphan?.status).toBe(StepRunStatus.failed);
    expect(orphan?.feedback).toBe('process restarted');

    const resolveAttempts = runsOf(db, iterationId)
      .filter((run) => run.step === PipelineStep.resolve)
      .map((run) => run.attempt)
      .sort((a, b) => a - b);
    expect(resolveAttempts).toEqual([1, 2]);
    expect(
      stepCalls(pi, iterationId).map((call) => call.options?.stepRunId),
    ).toHaveLength(2);

    const reviewRuns = runsOf(db, iterationId).filter(
      (run) => run.step === PipelineStep.review,
    );
    expect(reviewRuns).toHaveLength(1);
    expect(reviewRuns[0].status).toBe(StepRunStatus.success);
  });

  it('все шаги success, итерация running → resume со следующего шага пайплайна', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve, PipelineStep.review];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.running,
      steps,
    });
    seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.success,
    );
    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.review));
    const deps = makeDeps(pi);

    await resumeOrphanedIterations(db, deps);

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    const resolveRuns = runsOf(db, iterationId).filter(
      (run) => run.step === PipelineStep.resolve,
    );
    expect(resolveRuns).toHaveLength(1);
    const reviewRuns = runsOf(db, iterationId).filter(
      (run) => run.step === PipelineStep.review,
    );
    expect(reviewRuns).toHaveLength(1);
    expect(reviewRuns[0].attempt).toBe(1);
    expect(reviewRuns[0].status).toBe(StepRunStatus.success);
    expect(stepCalls(pi, iterationId)).toHaveLength(1);
  });

  it('пайплайн исчерпан → completed без запуска агентов', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.running,
      steps,
    });
    seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.success,
    );
    const pi = new FakePiRunner();
    const deps = makeDeps(pi);

    await resumeOrphanedIterations(db, deps);

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    expect(issueStatus(db, issueId)).toBe(TaskStatus.completed);
    expect(runsOf(db, iterationId)).toHaveLength(1);
    expect(pi.calls).toHaveLength(0);
  });

  it('терминальные итерации не трогает, даже с running-шагом внутри', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const completedId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.completed,
      steps,
    });
    const failedId = seedIteration(db, issueId, {
      number: 2,
      status: TaskStatus.failed,
      steps,
    });
    const cancelledId = seedIteration(db, issueId, {
      number: 3,
      status: TaskStatus.cancelled,
      steps,
    });
    const runningRunId = seedStepRun(
      db,
      issueId,
      failedId,
      PipelineStep.resolve,
      1,
      StepRunStatus.running,
    );
    const pi = new FakePiRunner();
    const deps = makeDeps(pi);

    await resumeOrphanedIterations(db, deps);

    expect(iterationStatus(db, completedId)).toBe(TaskStatus.completed);
    expect(iterationStatus(db, failedId)).toBe(TaskStatus.failed);
    expect(iterationStatus(db, cancelledId)).toBe(TaskStatus.cancelled);
    expect(
      db.select().from(stepRuns).where(eq(stepRuns.id, runningRunId)).get()
        ?.status,
    ).toBe(StepRunStatus.running);
    expect(pi.calls).toHaveLength(0);
  });

  it('повторный вызов идемпотентен: новых прогонов и запусков нет', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.running,
      steps,
    });
    seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.running,
    );
    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.resolve));
    const deps = makeDeps(pi);

    await resumeOrphanedIterations(db, deps);
    await flush();
    const runsAfterFirst = runsOf(db, iterationId).length;
    const callsAfterFirst = pi.calls.length;

    await resumeOrphanedIterations(db, deps);
    await flush();

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    expect(runsOf(db, iterationId)).toHaveLength(runsAfterFirst);
    expect(pi.calls).toHaveLength(callsAfterFirst);
  });

  it('preparing без step_runs → resume с первого шага пайплайна', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.preparing,
      steps,
    });
    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.resolve));
    const deps = makeDeps(pi);

    await resumeOrphanedIterations(db, deps);

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    const runs = runsOf(db, iterationId);
    expect(runs).toHaveLength(1);
    expect(runs[0].step).toBe(PipelineStep.resolve);
    expect(runs[0].attempt).toBe(1);
    expect(runs[0].status).toBe(StepRunStatus.success);
  });

  it('reconcile с leaveOrphanedIterations оставляет сироту восстановлению', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.running,
      steps,
    });
    const runId = seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.running,
    );

    reconcileInterruptedRuns(db, { leaveOrphanedIterations: true });

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.running);
    expect(
      db.select().from(stepRuns).where(eq(stepRuns.id, runId)).get()?.status,
    ).toBe(StepRunStatus.running);

    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.resolve));
    await resumeOrphanedIterations(db, makeDeps(pi));

    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    expect(
      db.select().from(stepRuns).where(eq(stepRuns.id, runId)).get()?.feedback,
    ).toBe('process restarted');
  });

  it('итерация, запущенная очередью в этом процессе, не считается сиротой', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.pending,
      steps,
    });
    const pi = new HangingPiRunner();
    const deps = makeDeps(pi);

    await resumePendingIterations(db, deps);
    await waitFor(() =>
      iterationStatus(db, iterationId) !== TaskStatus.pending
        ? true
        : undefined,
    );

    await resumeOrphanedIterations(db, deps);
    await flush();

    expect(pi.calls).toBe(1);
    expect(runsOf(db, iterationId)).toHaveLength(1);
  });
});

describe('POST /iterations/:id/resume — fire-and-forget', () => {
  function makeApp(pi: PiRunner) {
    const db = createDb(':memory:');
    const root = tempRoot();
    const app = buildApp(db, { pi, workspaceRoot: root });
    cleanups.push(async () => {
      await app.close();
    });
    return { db, app };
  }

  it('отвечает сразу, пока run ещё не завершился', async () => {
    const pi = new HangingPiRunner();
    const { db, app } = makeApp(pi);
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.failed,
      steps,
    });

    const startedAt = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${iterationId}/resume`,
      payload: { fromStep: PipelineStep.resolve },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(Date.now() - startedAt).toBeLessThan(2000);

    await waitFor(() =>
      iterationStatus(db, iterationId) === TaskStatus.running
        ? true
        : undefined,
    );
    await waitFor(() =>
      runsOf(db, iterationId).length > 0 ? true : undefined,
    );
    expect(pi.calls).toBe(1);
  });

  it('валидация синхронна: 400 и 409 без запуска run', async () => {
    const pi = new HangingPiRunner();
    const { db, app } = makeApp(pi);
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const failedId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.failed,
      steps,
    });
    const completedId = seedIteration(db, issueId, {
      number: 2,
      status: TaskStatus.completed,
      steps,
    });

    const bad = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${failedId}/resume`,
      payload: { fromStep: 'bogus' },
    });
    expect(bad.statusCode).toBe(400);

    const notFailed = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${completedId}/resume`,
      payload: { fromStep: PipelineStep.resolve },
    });
    expect(notFailed.statusCode).toBe(409);
    expect(notFailed.json()).toEqual({ error: 'iteration is not failed' });

    const unknown = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${randomUUID()}/resume`,
      payload: { fromStep: PipelineStep.resolve },
    });
    expect(unknown.statusCode).toBe(409);

    await flush();
    expect(pi.calls).toBe(0);
    expect(iterationStatus(db, failedId)).toBe(TaskStatus.failed);
  });

  it('completed + последний pr-run failed (publish упал) → 200 и запуск', async () => {
    const pi = new HangingPiRunner();
    const { db, app } = makeApp(pi);
    const steps = [PipelineStep.resolve, PipelineStep.pr];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.completed,
      steps,
    });
    seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.success,
    );
    seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.pr,
      1,
      StepRunStatus.failed,
    );

    const res = await app.inject({
      method: 'POST',
      url: `${ITERATIONS}/${iterationId}/resume`,
      payload: { fromStep: PipelineStep.pr },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    await waitFor(() =>
      iterationStatus(db, iterationId) === TaskStatus.running
        ? true
        : undefined,
    );
    await waitFor(() => (pi.calls > 0 ? true : undefined));
    expect(pi.calls).toBe(1);
  });

  it('completed + pr-run success → 409; побеждает последний run шага', async () => {
    const pi = new HangingPiRunner();
    const { db, app } = makeApp(pi);
    const steps = [PipelineStep.resolve, PipelineStep.pr];
    const issueId = seedIssue(db, steps);
    const successId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.completed,
      steps,
    });
    seedStepRun(
      db,
      issueId,
      successId,
      PipelineStep.pr,
      1,
      StepRunStatus.success,
    );
    const retriedId = seedIteration(db, issueId, {
      number: 2,
      status: TaskStatus.completed,
      steps,
    });
    seedStepRun(
      db,
      issueId,
      retriedId,
      PipelineStep.pr,
      1,
      StepRunStatus.failed,
    );
    seedStepRun(
      db,
      issueId,
      retriedId,
      PipelineStep.pr,
      2,
      StepRunStatus.success,
    );

    for (const id of [successId, retriedId]) {
      const res = await app.inject({
        method: 'POST',
        url: `${ITERATIONS}/${id}/resume`,
        payload: { fromStep: PipelineStep.pr },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'iteration is not failed' });
    }

    await flush();
    expect(pi.calls).toBe(0);
    expect(iterationStatus(db, successId)).toBe(TaskStatus.completed);
    expect(iterationStatus(db, retriedId)).toBe(TaskStatus.completed);
  });
});
describe('resumeOrphanedManagerRuns — standalone report после рестарта', () => {
  function seedCompletedIssueWithReportOrphan(
    db: Db,
    orphanStatus: StepRunStatus = StepRunStatus.running,
  ): { issueId: string; iterationId: string; orphanRunId: string } {
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 44,
      status: TaskStatus.completed,
      steps,
    });
    const orphanRunId = seedStepRun(
      db,
      issueId,
      null,
      PipelineStep.manager,
      39,
      orphanStatus,
    );
    return { issueId, iterationId, orphanRunId };
  }

  function runById(db: Db, id: string) {
    return db.select().from(stepRuns).where(eq(stepRuns.id, id)).get();
  }

  it('осиротевший report на completed-итерации → failed и ровно один перезапуск', async () => {
    const db = createDb(':memory:');
    const { issueId, iterationId, orphanRunId } =
      seedCompletedIssueWithReportOrphan(db);

    reconcileInterruptedRuns(db, { leaveOrphanedIterations: true });
    expect(runById(db, orphanRunId)?.status).toBe(StepRunStatus.failed);

    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.manager));
    const deps = makeDeps(pi);
    vi.mocked(runManagerAgent).mockClear();

    await resumeOrphanedManagerRuns(db, deps);
    await waitFor(() =>
      managerRunsOf(db, issueId).length === 2 ? true : undefined,
    );
    await waitFor(() =>
      managerRunsOf(db, issueId).every(
        (run) =>
          run.status !== StepRunStatus.running &&
          run.status !== StepRunStatus.pending,
      )
        ? true
        : undefined,
    );

    const orphan = runById(db, orphanRunId);
    expect(orphan?.status).toBe(StepRunStatus.failed);
    expect(orphan?.feedback).toBe('process restarted');
    const relaunched = managerRunsOf(db, issueId).filter(
      (run) => run.id !== orphanRunId,
    );
    expect(relaunched).toHaveLength(1);
    expect(relaunched[0].attempt).toBe(2);
    expect(vi.mocked(runManagerAgent)).toHaveBeenCalledTimes(1);
    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);

    await resumeOrphanedManagerRuns(db, deps);
    await flush();
    expect(managerRunsOf(db, issueId)).toHaveLength(2);
    expect(vi.mocked(runManagerAgent)).toHaveBeenCalledTimes(1);
  });

  it('активный report-прогон → перезапуск пропускается', async () => {
    const db = createDb(':memory:');
    const { issueId, orphanRunId } = seedCompletedIssueWithReportOrphan(db);
    markManagerRunActive(issueId);
    cleanups.push(() => unmarkManagerRunActive(issueId));
    const pi = new FakePiRunner();
    const deps = makeDeps(pi);
    vi.mocked(runManagerAgent).mockClear();

    await resumeOrphanedManagerRuns(db, deps);
    await flush();

    expect(vi.mocked(runManagerAgent)).not.toHaveBeenCalled();
    expect(managerRunsOf(db, issueId)).toHaveLength(1);
    expect(runById(db, orphanRunId)?.status).toBe(StepRunStatus.failed);
    expect(runById(db, orphanRunId)?.feedback).toBe('process restarted');
    expect(pi.calls).toHaveLength(0);
  });

  it('падение перезапуска не ломает boot: следующая задача перезапускается', async () => {
    const db = createDb(':memory:');
    const first = seedCompletedIssueWithReportOrphan(db);
    const second = seedCompletedIssueWithReportOrphan(db);
    const pi = new FakePiRunner();
    pi.enqueue(pass(PipelineStep.manager));
    const deps = makeDeps(pi);
    vi.mocked(runManagerAgent).mockClear();
    vi.mocked(runManagerAgent).mockImplementationOnce(() => {
      throw new Error('relaunch boom');
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(
        resumeOrphanedManagerRuns(db, deps),
      ).resolves.toBeUndefined();
    } finally {
      errSpy.mockRestore();
    }

    await waitFor(() =>
      managerRunsOf(db, second.issueId).length === 2 ? true : undefined,
    );
    expect(managerRunsOf(db, first.issueId)).toHaveLength(1);
    expect(runById(db, first.orphanRunId)?.feedback).toBe('process restarted');
    expect(vi.mocked(runManagerAgent)).toHaveBeenCalledTimes(2);
  });

  it('не-report сирота на терминальной итерации не трогается', async () => {
    const db = createDb(':memory:');
    const steps = [PipelineStep.resolve];
    const issueId = seedIssue(db, steps);
    const iterationId = seedIteration(db, issueId, {
      number: 1,
      status: TaskStatus.completed,
      steps,
    });
    const orphanRunId = seedStepRun(
      db,
      issueId,
      iterationId,
      PipelineStep.resolve,
      1,
      StepRunStatus.running,
    );
    const pi = new FakePiRunner();
    const deps = makeDeps(pi);
    vi.mocked(runManagerAgent).mockClear();

    await resumeOrphanedManagerRuns(db, deps);
    await flush();

    expect(runById(db, orphanRunId)?.status).toBe(StepRunStatus.running);
    expect(iterationStatus(db, iterationId)).toBe(TaskStatus.completed);
    expect(vi.mocked(runManagerAgent)).not.toHaveBeenCalled();
    expect(pi.calls).toHaveLength(0);
  });
});
