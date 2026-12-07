import { StepRunStatus } from '@issue-resolver/shared';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { reconcileInterruptedRuns } from '../src/db/reconcile';
import { issues, iterations, stepRuns } from '../src/db/schema';

const NOW = '2026-06-01T00:00:00.000Z';

function newId(): string {
  return randomUUID();
}

function insertIssue(
  db: Db,
  status: 'running' | 'preparing' | 'completed' | 'question' | 'failed',
): string {
  const id = newId();
  db.insert(issues)
    .values({
      id,
      title: 'Задача примирения',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function insertIteration(
  db: Db,
  issueId: string,
  status: 'running' | 'preparing' | 'pending' | 'completed',
): string {
  const id = newId();
  db.insert(iterations)
    .values({
      id,
      issue_id: issueId,
      number: 1,
      context: '',
      steps: ['resolve'],
      status,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function insertStepRun(
  db: Db,
  iterationId: string,
  status: StepRunStatus,
  attempt: number,
): string {
  const id = newId();
  const issueId =
    db
      .select({ issue_id: iterations.issue_id })
      .from(iterations)
      .where(eq(iterations.id, iterationId))
      .get()?.issue_id ?? '';
  db.insert(stepRuns)
    .values({
      id,
      issue_id: issueId,
      iteration_id: iterationId,
      step: 'resolve',
      attempt,
      status,
      context: 'ctx',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

describe('reconcileInterruptedRuns', () => {
  it('переводит прерванные шаги в failed с feedback, итерацию и задачу в failed', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'running');
    const iterationId = insertIteration(db, issueId, 'running');
    insertStepRun(db, iterationId, StepRunStatus.running, 1);
    insertStepRun(db, iterationId, StepRunStatus.pending, 2);
    insertStepRun(db, iterationId, StepRunStatus.needs_input, 3);
    insertStepRun(db, iterationId, StepRunStatus.success, 4);
    insertStepRun(db, iterationId, StepRunStatus.failed, 5);

    reconcileInterruptedRuns(db);

    const runStatuses = db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.iteration_id, iterationId))
      .all();

    const interrupted = runStatuses.filter(
      (row) => row.feedback === 'interrupted by server restart',
    );
    expect(interrupted).toHaveLength(3);
    expect(interrupted.every((row) => row.status === StepRunStatus.failed)).toBe(true);

    const success = runStatuses.find((row) => row.status === StepRunStatus.success);
    expect(success?.feedback).toBeNull();
    const preexistingFailed = runStatuses.filter(
      (row) => row.status === StepRunStatus.failed && row.feedback === null,
    );
    expect(preexistingFailed).toHaveLength(1);

    const iteration = db
      .select()
      .from(iterations)
      .where(eq(iterations.id, iterationId))
      .get();
    expect(iteration?.status).toBe('failed');

    const issue = db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();
    expect(issue?.status).toBe('failed');
  });

  it('не трогает завершённые итерации, их шаги и задачи', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'completed');
    const iterationId = insertIteration(db, issueId, 'completed');
    insertStepRun(db, iterationId, StepRunStatus.success, 1);
    const otherIssueId = insertIssue(db, 'completed');
    insertIteration(db, otherIssueId, 'completed');

    reconcileInterruptedRuns(db);

    const iteration = db
      .select()
      .from(iterations)
      .where(eq(iterations.id, iterationId))
      .get();
    expect(iteration?.status).toBe('completed');

    const runs = db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.iteration_id, iterationId))
      .all();
    expect(runs.every((row) => row.status === StepRunStatus.success)).toBe(true);

    const issue = db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();
    expect(issue?.status).toBe('completed');
  });

  it('не трогает окончательно завершённый шаг у running-итерации (только прерванные)', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'running');
    const iterationId = insertIteration(db, issueId, 'running');
    const doneStep = insertStepRun(db, iterationId, StepRunStatus.success, 1);
    insertStepRun(db, iterationId, StepRunStatus.running, 2);

    reconcileInterruptedRuns(db);

    const doneAfter = db.select().from(stepRuns).where(eq(stepRuns.id, doneStep)).get();
    expect(doneAfter?.status).toBe('success');
  });

  it('доводит preparing-итерацию и задачу до failed (прерванная подготовка)', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'preparing');
    const iterationId = insertIteration(db, issueId, 'preparing');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(iterations).where(eq(iterations.id, iterationId)).get()
        ?.status,
    ).toBe('failed');
    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('failed');
  });

  it('доводит pending-итерацию задачи в preparing до failed (смерть до runIssueIteration)', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'preparing');
    const iterationId = insertIteration(db, issueId, 'pending');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(iterations).where(eq(iterations.id, iterationId)).get()
        ?.status,
    ).toBe('failed');
    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('failed');
  });

  it('не трогает pending-итерацию без preparing-задачи', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'running');
    const iterationId = insertIteration(db, issueId, 'pending');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(iterations).where(eq(iterations.id, iterationId)).get()
        ?.status,
    ).toBe('pending');
    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('running');
  });

  it('задача в question после рестарта доводится до failed (вопрос без живой сессии)', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'question');
    const iterationId = insertIteration(db, issueId, 'running');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(iterations).where(eq(iterations.id, iterationId)).get()
        ?.status,
    ).toBe('failed');
    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('failed');
  });

  it('completed-задача с pending-итерацией → pending (очередь не пуста)', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'completed');
    insertIteration(db, issueId, 'pending');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('pending');
    const iteration = db
      .select()
      .from(iterations)
      .where(eq(iterations.issue_id, issueId))
      .get();
    expect(iteration?.status).toBe('pending');
  });

  it('failed-задача с pending-итерацией → pending', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'failed');
    insertIteration(db, issueId, 'pending');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('pending');
  });

  it('мёртвый dev_server_pid обнуляется вместе с портом', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'completed');
    db.update(issues)
      .set({ dev_server_pid: 2 ** 30, dev_server_port: 5199 })
      .where(eq(issues.id, issueId))
      .run();

    reconcileInterruptedRuns(db);

    const row = db.select().from(issues).where(eq(issues.id, issueId)).get();
    expect(row?.dev_server_pid).toBeNull();
    expect(row?.dev_server_port).toBeNull();
  });

  it('живой dev_server_pid переживает reconcile нетронутым', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'completed');
    const child = spawn('/bin/sh', ['-c', 'read _'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    try {
      db.update(issues)
        .set({ dev_server_pid: child.pid ?? 0, dev_server_port: 5199 })
        .where(eq(issues.id, issueId))
        .run();

      reconcileInterruptedRuns(db);

      const row = db.select().from(issues).where(eq(issues.id, issueId)).get();
      expect(row?.dev_server_pid).toBe(child.pid);
      expect(row?.dev_server_port).toBe(5199);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('задача без dev-сервера не получает лишних записей', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'completed');

    reconcileInterruptedRuns(db);

    const row = db.select().from(issues).where(eq(issues.id, issueId)).get();
    expect(row?.dev_server_pid).toBeNull();
    expect(row?.dev_server_port).toBeNull();
    expect(row?.updated_at).toBe(NOW);
  });

  it('completed-задача без pending-итераций не трогается', () => {
    const db = createDb(':memory:');
    const issueId = insertIssue(db, 'completed');
    insertIteration(db, issueId, 'completed');

    reconcileInterruptedRuns(db);

    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe('completed');
  });
});