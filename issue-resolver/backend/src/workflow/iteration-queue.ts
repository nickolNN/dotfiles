import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  PipelineStep,
  StepRunStatus,
  StepTransitionKind,
  TaskStatus,
  nextStepDecision,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { listIssueRepositories } from '../repositories/issue-repositories.repo';
import { issues, iterations, stepRuns } from '../db/schema';
import { nowIso } from '../db/rows';
import type { IterationRunDeps } from './service-contracts';
import { startIteration, startIterationIssue } from './start-iteration';
import { resumeFailedIteration } from './iteration-resume';
import { canonicalStepOrder } from './iteration/pipeline-order';
import {
  publishIterationStatus,
  setIssueStatus,
  setIterationStatus,
} from './iteration-status';

const locallyStartedIterations = new Set<string>();

const ORPHANED_ITERATION_STATUSES: TaskStatus[] = [
  TaskStatus.running,
  TaskStatus.preparing,
];

const ORPHANED_STEP_STATUSES: StepRunStatus[] = [
  StepRunStatus.running,
  StepRunStatus.pending,
];

export async function resumePendingIterations(
  db: Db,
  deps: IterationRunDeps,
): Promise<void> {
  const queued = db
    .select({ issueId: iterations.issue_id })
    .from(iterations)
    .where(eq(iterations.status, TaskStatus.pending))
    .all();
  for (const issueId of new Set(queued.map((row) => row.issueId))) {
    await startNextPendingIteration(db, deps, issueId);
  }
}

export async function startNextPendingIteration(
  db: Db,
  deps: IterationRunDeps,
  issueId: string,
): Promise<void> {
  const busy = db
    .select({ id: iterations.id })
    .from(iterations)
    .where(
      and(
        eq(iterations.issue_id, issueId),
        inArray(iterations.status, [TaskStatus.running, TaskStatus.preparing]),
      ),
    )
    .get();
  if (busy) return;

  const next = db
    .select()
    .from(iterations)
    .where(
      and(
        eq(iterations.issue_id, issueId),
        eq(iterations.status, TaskStatus.pending),
      ),
    )
    .orderBy(asc(iterations.number))
    .get();

  if (!next) return;

  const issue = db.select().from(issues).where(eq(issues.id, issueId)).get();
  if (!issue) return;

  const repositories = listIssueRepositories(db, issueId);

  locallyStartedIterations.add(next.id);

  console.error(
    `[queue] starting pending iteration ${next.id} (#${next.number}) for issue ${issueId}`,
  );

  startIteration(db, deps, {
    issue: startIterationIssue(issue),
    iteration: {
      id: next.id,
      issueId: issue.id,
      number: next.number,
      context: next.context,
      steps: next.steps,
      reviewContext: next.review_context ?? '',
      isReviewNeed: !!next.is_review_need,
      worker_count: next.worker_count ?? undefined,
    },
    models: {
      model: next.model ?? undefined,
      step_models: next.step_models ?? undefined,
      thinking_level: next.thinking_level ?? undefined,
      step_thinking_levels: next.step_thinking_levels ?? undefined,
    },
    repositories,
    devops: {
      devopsModel: deps.devopsModel,
      devopsThinkingLevel: deps.devopsThinkingLevel,
    },
  });
}

export async function resumeOrphanedIterations(
  db: Db,
  deps: IterationRunDeps,
): Promise<void> {
  const orphaned = db
    .select()
    .from(iterations)
    .where(inArray(iterations.status, ORPHANED_ITERATION_STATUSES))
    .all();
  for (const row of orphaned) {
    if (locallyStartedIterations.has(row.id)) continue;
    await recoverOrphanedIteration(db, deps, row);
  }
}

async function recoverOrphanedIteration(
  db: Db,
  deps: IterationRunDeps,
  row: typeof iterations.$inferSelect,
): Promise<void> {
  const runs = db
    .select()
    .from(stepRuns)
    .where(eq(stepRuns.iteration_id, row.id))
    .orderBy(asc(stepRuns.created_at), sql`rowid`)
    .all();
  const interrupted = runs.find((run) =>
    ORPHANED_STEP_STATUSES.includes(run.status),
  );
  if (interrupted) {
    db.update(stepRuns)
      .set({
        status: StepRunStatus.failed,
        feedback: 'process restarted',
        updated_at: nowIso(),
      })
      .where(
        and(
          eq(stepRuns.iteration_id, row.id),
          inArray(stepRuns.status, ORPHANED_STEP_STATUSES),
        ),
      )
      .run();
    await resumeOrphanFrom(db, deps, row, interrupted.step);
    return;
  }

  const issue = db
    .select()
    .from(issues)
    .where(eq(issues.id, row.issue_id))
    .get();
  const steps = canonicalStepOrder(
    row.steps.length > 0 ? row.steps : (issue?.pipeline_steps ?? []),
  );
  const last = runs.at(-1);
  let fromStep: PipelineStep | null;
  if (!last) {
    fromStep = steps[0] ?? null;
  } else if (last.status === StepRunStatus.success) {
    fromStep = advancedStep(steps, last.step);
  } else {
    fromStep = last.step;
  }

  if (fromStep === null) {
    completeOrphanedIteration(db, deps, row);
    return;
  }
  await resumeOrphanFrom(db, deps, row, fromStep);
}

function advancedStep(
  steps: PipelineStep[],
  currentStep: PipelineStep,
): PipelineStep | null {
  const decision = nextStepDecision({
    steps,
    currentStep,
    result: StepRunStatus.success,
    attempt: 1,
  });
  return decision.kind === StepTransitionKind.advance ? decision.nextStep : null;
}

async function resumeOrphanFrom(
  db: Db,
  deps: IterationRunDeps,
  row: typeof iterations.$inferSelect,
  fromStep: PipelineStep,
): Promise<void> {
  const now = nowIso();
  setIterationStatus(db, row.id, TaskStatus.failed, now);
  setIssueStatus(db, row.issue_id, TaskStatus.failed, now);
  console.error(
    `[queue] recovering orphaned iteration ${row.id} (#${row.number}) for issue ${row.issue_id} from ${fromStep}`,
  );
  await resumeFailedIteration(db, deps, row.id, fromStep, null);
}

function completeOrphanedIteration(
  db: Db,
  deps: IterationRunDeps,
  row: typeof iterations.$inferSelect,
): void {
  const now = nowIso();
  const hasNextPending = db
    .select({ id: iterations.id })
    .from(iterations)
    .where(
      and(
        eq(iterations.issue_id, row.issue_id),
        eq(iterations.status, TaskStatus.pending),
      ),
    )
    .get();
  setIterationStatus(db, row.id, TaskStatus.completed, now);
  setIssueStatus(
    db,
    row.issue_id,
    hasNextPending ? TaskStatus.pending : TaskStatus.completed,
    now,
  );
  publishIterationStatus(deps, row.issue_id, row.id, TaskStatus.completed, {
    ts: now,
  });
  console.error(
    `[queue] orphaned iteration ${row.id} (#${row.number}) for issue ${row.issue_id} finished its pipeline, marked completed`,
  );
  void startNextPendingIteration(db, deps, row.issue_id).catch((error) =>
    console.error(
      `[queue] startNextPendingIteration failed for issue ${row.issue_id}`,
      error,
    ),
  );
}