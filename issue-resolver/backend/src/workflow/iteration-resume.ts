import { and, desc, eq } from 'drizzle-orm';
import {
  PipelineStep,
  StepRunStatus,
  TaskStatus,
  parseStepReport,
} from '@issue-resolver/shared';
import type { ExecutionPlan } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { stepOutputs, stepRuns } from '../db/schema';
import { getIssueRow } from '../issues/queries';
import { listIssueRepositories } from '../repositories/issue-repositories.repo';
import { getIterationRow } from '../routes/params';
import { nowIso } from '../db/rows';
import { DEFAULT_WORKSPACE_ROOT, workspaceHostDirFor } from '../workspace/paths';
import { readExpandedPlan } from './plan-brief';
import { previousAttemptFeedback } from './prompts/feedback';
import { prepareIssueWorkspace } from './prepare-issue-workspace';
import { runIssueIteration } from './run-issue-iteration';
import { iterationPrepareDeps, startIterationIssue } from './start-iteration';
import { setIssueStatus, setIterationStatus } from './iteration-status';
import type { IterationResume } from './iteration/contracts';
import type { IterationRunDeps } from './service-contracts';

function refineExecutionOf(db: Db, iterationId: string): ExecutionPlan | null {
  const row = db
    .select({ report: stepOutputs.report })
    .from(stepOutputs)
    .innerJoin(stepRuns, eq(stepOutputs.step_run_id, stepRuns.id))
    .where(
      and(
        eq(stepRuns.iteration_id, iterationId),
        eq(stepRuns.step, PipelineStep.refine),
      ),
    )
    .orderBy(desc(stepRuns.created_at))
    .get();
  if (!row) return null;
  return parseStepReport(row.report)?.execution ?? null;
}

export async function resumeNeedsInputIteration(
  db: Db,
  deps: IterationRunDeps,
  iterationId: string,
  answer: string,
): Promise<boolean> {
  const parked = db
    .select()
    .from(stepRuns)
    .where(
      and(
        eq(stepRuns.iteration_id, iterationId),
        eq(stepRuns.status, StepRunStatus.needs_input),
      ),
    )
    .orderBy(desc(stepRuns.created_at))
    .get();
  if (!parked) return false;
  const iteration = getIterationRow(db, iterationId);
  if (!iteration) return false;
  const issue = getIssueRow(db, iteration.issue_id);
  if (!issue) return false;

  const fromStep =
    parked.step === PipelineStep.refine
      ? PipelineStep.refine
      : PipelineStep.resolve;
  const workspaceHostDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    issue.id,
  );
  const expanded = await readExpandedPlan(workspaceHostDir);
  const resume: IterationResume = {
    fromStep,
    feedback: answer,
    plan: expanded?.text ?? null,
    execution: refineExecutionOf(db, iterationId),
  };

  await launchResume(db, deps, iterationId, resume);
  return true;
}

export function latestStepRunFailed(
  db: Db,
  iterationId: string,
  fromStep: PipelineStep,
): boolean {
  const latest = db
    .select({ status: stepRuns.status })
    .from(stepRuns)
    .where(
      and(
        eq(stepRuns.iteration_id, iterationId),
        eq(stepRuns.step, fromStep),
      ),
    )
    .orderBy(desc(stepRuns.created_at), desc(stepRuns.attempt))
    .get();
  return latest?.status === StepRunStatus.failed;
}

export async function resumeFailedIteration(
  db: Db,
  deps: IterationRunDeps,
  iterationId: string,
  fromStep: PipelineStep,
  feedback: string | null,
): Promise<boolean> {
  const iteration = getIterationRow(db, iterationId);
  if (
    !iteration ||
    (iteration.status !== TaskStatus.failed &&
      iteration.status !== TaskStatus.cancelled &&
      !(
        iteration.status === TaskStatus.completed &&
        latestStepRunFailed(db, iterationId, fromStep)
      ))
  )
    return false;
  const issue = getIssueRow(db, iteration.issue_id);
  if (!issue) return false;
  const workspaceHostDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    issue.id,
  );
  const expanded = await readExpandedPlan(workspaceHostDir);
  let text = feedback;
  if (text === null && fromStep === PipelineStep.resolve) {
    const row = db
      .select({ report: stepOutputs.report })
      .from(stepOutputs)
      .innerJoin(stepRuns, eq(stepOutputs.step_run_id, stepRuns.id))
      .where(
        and(
          eq(stepRuns.iteration_id, iterationId),
          eq(stepRuns.step, PipelineStep.review),
        ),
      )
      .orderBy(desc(stepRuns.created_at))
      .get();
    text = previousAttemptFeedback(
      PipelineStep.review,
      row ? parseStepReport(row.report) : null,
    );
  }
  await launchResume(db, deps, iterationId, {
    fromStep,
    feedback: text,
    plan: expanded?.text ?? null,
    execution: refineExecutionOf(db, iterationId),
  });
  return true;
}

async function launchResume(
  db: Db,
  deps: IterationRunDeps,
  iterationId: string,
  resume: IterationResume,
): Promise<void> {
  const iteration = getIterationRow(db, iterationId);
  if (!iteration) throw new Error(`iteration ${iterationId} not found`);
  const issue = getIssueRow(db, iteration.issue_id);
  if (!issue) throw new Error(`issue ${iteration.issue_id} not found`);
  const repositories = listIssueRepositories(db, issue.id);
  const now = nowIso();
  setIterationStatus(db, iterationId, TaskStatus.running, now);
  setIssueStatus(db, issue.id, TaskStatus.running, now);

  const repoWorkspaces = await prepareIssueWorkspace(
    db,
    iterationPrepareDeps(db, deps, {
      devopsModel: issue.devops_model ?? undefined,
      devopsThinkingLevel: issue.devops_thinking_level ?? undefined,
    }),
    { issueId: issue.id, iterationId, repositories },
  );

  await runIssueIteration(
    db,
    deps,
    {
      issue: startIterationIssue(issue),
      iteration: {
        id: iteration.id,
        issueId: issue.id,
        number: iteration.number,
        context: iteration.context,
        steps: iteration.steps,
        reviewContext: iteration.review_context ?? '',
        isReviewNeed: !!iteration.is_review_need,
        worker_count: iteration.worker_count ?? undefined,
      },
      repositories,
      repoWorkspaces,
      model: iteration.model ?? undefined,
      step_models: iteration.step_models ?? undefined,
      thinking_level: iteration.thinking_level ?? undefined,
      step_thinking_levels: iteration.step_thinking_levels ?? undefined,
    },
    resume,
  );
}