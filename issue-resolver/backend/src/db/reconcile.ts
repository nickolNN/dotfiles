import { StepRunStatus, TaskStatus } from '@issue-resolver/shared';

import { and, eq, inArray, isNotNull, isNull, notInArray, or } from 'drizzle-orm';
import type { Db } from './client';
import { issues, iterations, stepRuns } from './schema';
import { nowIso } from './rows';
import { isProcessAlive } from '../workflow/dev-server';

export const RESTART_INTERRUPTED_FEEDBACK = 'interrupted by server restart';

const INTERRUPTED_STEP_STATUSES: StepRunStatus[] = [
  StepRunStatus.pending,
  StepRunStatus.running,
  StepRunStatus.needs_input,
];

export interface ReconcileOptions {
  leaveOrphanedIterations?: boolean;
}

export function reconcileInterruptedRuns(
  db: Db,
  options?: ReconcileOptions,
): void {
  const now = nowIso();
  const leaveOrphans = options?.leaveOrphanedIterations === true;

  const orphanedIterationIds = db
    .select({ id: iterations.id })
    .from(iterations)
    .where(inArray(iterations.status, [TaskStatus.running, TaskStatus.preparing]));
  const interruptedStepWhere = leaveOrphans
    ? and(
        inArray(stepRuns.status, INTERRUPTED_STEP_STATUSES),
        or(
          notInArray(stepRuns.status, [
            StepRunStatus.running,
            StepRunStatus.pending,
          ]),
          isNull(stepRuns.iteration_id),
          notInArray(stepRuns.iteration_id, orphanedIterationIds),
        ),
      )
    : inArray(stepRuns.status, INTERRUPTED_STEP_STATUSES);

  const interrupted = db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(interruptedStepWhere)
    .all();

  if (interrupted.length > 0) {
    db.update(stepRuns)
      .set({
        status: StepRunStatus.failed,
        feedback: RESTART_INTERRUPTED_FEEDBACK,
        updated_at: now,
      })
      .where(interruptedStepWhere)
      .run();
  }

  const interruptedIterationWhere = leaveOrphans
    ? and(
        eq(iterations.status, TaskStatus.pending),
        eq(issues.status, TaskStatus.preparing),
      )
    : or(
        inArray(iterations.status, [TaskStatus.running, TaskStatus.preparing]),
        and(eq(iterations.status, TaskStatus.pending), eq(issues.status, TaskStatus.preparing)),
      );

  const interruptedIterations = db
    .select({ id: iterations.id, issueId: iterations.issue_id })
    .from(iterations)
    .innerJoin(issues, eq(issues.id, iterations.issue_id))
    .where(interruptedIterationWhere)
    .all();

  if (interruptedIterations.length > 0) {
    db.update(iterations)
      .set({ status: StepRunStatus.failed, updated_at: now })
      .where(
        inArray(
          iterations.id,
          interruptedIterations.map((row) => row.id),
        ),
      )
      .run();

    const issueIds = [
      ...new Set(interruptedIterations.map((row) => row.issueId)),
    ];
    if (issueIds.length > 0) {
      db.update(issues)
        .set({ status: StepRunStatus.failed, updated_at: now })
        .where(
          and(
            inArray(issues.id, issueIds),
            inArray(issues.status, [TaskStatus.running, TaskStatus.preparing, TaskStatus.question]),
          ),
        )
        .run();
    }
  }

  if (interrupted.length > 0 || interruptedIterations.length > 0) {
    console.error(
      `[reconcile] interrupted by restart: ${interrupted.length} step_run(s) → failed, ${interruptedIterations.length} iteration(s) → failed`,
    );
  }

  const stalePending = db
    .select({ issueId: iterations.issue_id })
    .from(iterations)
    .innerJoin(issues, eq(issues.id, iterations.issue_id))
    .where(
      and(
        eq(iterations.status, TaskStatus.pending),
        inArray(issues.status, [TaskStatus.completed, TaskStatus.failed]),
      ),
    )
    .all();

  if (stalePending.length > 0) {
    const ids = [...new Set(stalePending.map((row) => row.issueId))];
    db.update(issues)
      .set({ status: TaskStatus.pending, updated_at: now })
      .where(inArray(issues.id, ids))
      .run();
    console.error(
      `[reconcile] stale pending iteration(s) in completed/failed issue(s): ${ids.length} issue(s) → pending`,
    );
  }

  const deadDevServers = db
    .select({ id: issues.id, pid: issues.dev_server_pid })
    .from(issues)
    .where(isNotNull(issues.dev_server_pid))
    .all()
    .filter((row) => row.pid !== null && !isProcessAlive(row.pid));

  if (deadDevServers.length > 0) {
    db.update(issues)
      .set({ dev_server_pid: null, dev_server_port: null })
      .where(inArray(issues.id, deadDevServers.map((row) => row.id)))
      .run();
    console.error(
      `[reconcile] dead dev server(s): ${deadDevServers.length} issue(s) → dev_server_pid/port cleared`,
    );
  }
}