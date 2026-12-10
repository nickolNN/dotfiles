import { and, eq, inArray, or } from 'drizzle-orm';
import {
  extractRepoNameFromUrl,
  PipelineStep,
  StepRunStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { RESTART_INTERRUPTED_FEEDBACK } from '../db/reconcile';
import { issues, iterations, stepRuns } from '../db/schema';
import { nowIso } from '../db/rows';
import { listIssueRepositories } from '../repositories/issue-repositories.repo';
import { buildStepPrompt } from './prompts';
import { isReportRunActive, runReportAgent } from './report-run';
import { reportModelFor } from './report-settings';
import { refreshLatestResultSnapshot } from './result-snapshot';
import type { IterationRunDeps } from './service-contracts';
import {
  containerNameFor,
  DEFAULT_WORKSPACE_ROOT,
  workspaceContainerDirFor,
  workspaceHostDirFor,
} from '../workspace/paths';

const ORPHANED_REPORT_STATUSES: StepRunStatus[] = [
  StepRunStatus.running,
  StepRunStatus.pending,
];

const TERMINAL_ITERATION_STATUSES: TaskStatus[] = [
  TaskStatus.completed,
  TaskStatus.failed,
  TaskStatus.cancelled,
];

export async function resumeOrphanedReportRuns(
  db: Db,
  deps: IterationRunDeps,
): Promise<void> {
  const orphaned = db
    .select()
    .from(stepRuns)
    .where(
      and(
        eq(stepRuns.step, PipelineStep.report),
        or(
          inArray(stepRuns.status, ORPHANED_REPORT_STATUSES),
          and(
            eq(stepRuns.status, StepRunStatus.failed),
            eq(stepRuns.feedback, RESTART_INTERRUPTED_FEEDBACK),
          ),
        ),
      ),
    )
    .all();
  const byIssue = new Map<string, string[]>();
  for (const run of orphaned) {
    byIssue.set(run.issue_id, [...(byIssue.get(run.issue_id) ?? []), run.id]);
  }
  for (const [issueId, runIds] of byIssue) {
    const iterationRows = db
      .select()
      .from(iterations)
      .where(eq(iterations.issue_id, issueId))
      .all();
    if (iterationRows.length === 0) continue;
    if (
      iterationRows.some(
        (row) => !TERMINAL_ITERATION_STATUSES.includes(row.status),
      )
    ) {
      continue;
    }
    db.update(stepRuns)
      .set({
        status: StepRunStatus.failed,
        feedback: 'process restarted',
        updated_at: nowIso(),
      })
      .where(inArray(stepRuns.id, runIds))
      .run();
    if (isReportRunActive(issueId)) continue;
    const issue = db.select().from(issues).where(eq(issues.id, issueId)).get();
    if (!issue) continue;
    try {
      relaunchReportRun(db, deps, issue, iterationRows);
    } catch (error) {
      console.error(
        `[queue] report relaunch failed for issue ${issueId}`,
        error,
      );
    }
  }
}

function relaunchReportRun(
  db: Db,
  deps: IterationRunDeps,
  issue: typeof issues.$inferSelect,
  iterationRows: Array<typeof iterations.$inferSelect>,
): void {
  const wsRoot = deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const hostDir = workspaceHostDirFor(wsRoot, issue.id);
  const repoWorkspaces = listIssueRepositories(db, issue.id).map(
    (repo) => `/${extractRepoNameFromUrl(repo.repository_url)}`,
  );
  const iterationCount = Math.max(...iterationRows.map((row) => row.number));
  const prompt = buildStepPrompt({
    step: PipelineStep.report,
    issueTitle: issue.title,
    description: issue.description ?? '',
    jiraText: null,
    context: `Task completed. Iterations: ${iterationCount}.`,
    feedback: null,
    repoPaths: repoWorkspaces,
    iterationCount,
    workingDir: deps.local ? hostDir : workspaceContainerDirFor(issue.id),
  });
  void runReportAgent({ ...deps, db }, {
    issueId: issue.id,
    containerName: containerNameFor(issue.id),
    hostDir,
    prompt,
    model: reportModelFor(db, issue.id),
    trigger: 'manual',
    origin: null,
  })
    .then(() =>
      refreshLatestResultSnapshot(db, deps.workspaceRoot, issue.id).catch(
        (error) => console.error('refresh report snapshot failed', error),
      ),
    )
    .catch((error) =>
      console.error(
        `[queue] report relaunch failed for issue ${issue.id}`,
        error,
      ),
    );
}