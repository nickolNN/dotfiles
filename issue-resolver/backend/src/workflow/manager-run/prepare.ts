import { join } from 'node:path';
import { PipelineStep, StepRunStatus } from '@issue-resolver/shared';
import {
  createStepRun,
  listStepRunsByIssue,
  updateStepRun,
} from '../../repositories/step-runs.repo';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../../workspace/paths';
import {
  archiveReportArtifacts,
  archiveReportSession,
} from '../report-archive';
import { stepStatusEvent } from '../sse-events';
import { persistStepRunResult } from '../step-run-persist';
import { markManagerRunActive, recordManagerOutcome } from './tracking';
import type { ManagerRunDeps, RunManagerAgentInput } from './types';
import { messageOf } from '../../util/errors';

export type BeginManagerRun =
  | { ok: true; startedAt: number }
  | { ok: false; done: Promise<void> };

export async function recordManagerRun(
  deps: ManagerRunDeps,
  input: RunManagerAgentInput,
): Promise<string | null> {
  try {
    const previous = await listStepRunsByIssue(deps.db, input.issueId);
    const stepRun = await createStepRun(deps.db, {
      issueId: input.issueId,
      iterationId: null,
      step: PipelineStep.manager,
      attempt: previous.filter((run) => run.step === PipelineStep.manager).length + 1,
      context: input.trigger ?? 'manager',
    });
    await updateStepRun(deps.db, stepRun.id, { status: StepRunStatus.running });
    return stepRun.id;
  } catch (error) {
    console.error('manager run record failed', {
      issueId: input.issueId,
      error,
    });
    return null;
  }
}

export function beginManagerRun(
  deps: ManagerRunDeps,
  input: RunManagerAgentInput,
  managerRunId: string,
  stepRunId: string,
): BeginManagerRun {
  let archive;
  try {
    archive = archiveReportArtifacts(deps.workspaceRoot, input.issueId);
  } catch (error) {
    return { ok: false, done: failArchived(deps, input, managerRunId, stepRunId, error) };
  }

  const startedAt = Date.now();
  const staleSessions = archiveSession(deps, input, managerRunId, startedAt);
  console.log(
    `manager agent started: issue=${input.issueId} trigger=${input.trigger ?? 'unknown'}${input.origin ? ` origin=${input.origin}` : ''} archived=${archive.dir ?? 'none'} files=[${archive.files.join(', ')}] sessionReset=[${staleSessions.join(', ')}] at=${new Date(startedAt).toISOString()}`,
  );
  deps.sse.publish(
    stepStatusEvent(input.issueId, managerRunId, StepRunStatus.running, {
      step: PipelineStep.manager,
      model: input.model ?? null,
    }),
  );
  markManagerRunActive(input.issueId);
  return { ok: true, startedAt };
}

async function failArchived(
  deps: ManagerRunDeps,
  input: RunManagerAgentInput,
  managerRunId: string,
  stepRunId: string,
  error: unknown,
): Promise<void> {
  console.error('report artifacts archive failed', {
    issueId: input.issueId,
    error,
  });
  recordManagerOutcome(input.issueId, true);
  deps.sse.publish(
    stepStatusEvent(input.issueId, managerRunId, StepRunStatus.failed),
  );
  await persistStepRunResult(deps.db, stepRunId, {
    label: 'manager',
    status: StepRunStatus.failed,
    feedback: `archive failed: ${messageOf(error)}`,
    report: { artifacts: { md: false, html: false } },
    stdout: '',
    stderr: '',
    notices: [],
    stats: null,
  });
}

function archiveSession(
  deps: ManagerRunDeps,
  input: RunManagerAgentInput,
  managerRunId: string,
  startedAt: number,
): string[] {
  try {
    return archiveReportSession(
      input.issueId,
      managerRunId,
      join(
        workspaceHostDirFor(
          deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
          input.issueId,
        ),
        'reports',
        new Date(startedAt).toISOString(),
        'session',
      ),
    );
  } catch (error) {
    console.error('report session archive failed', {
      issueId: input.issueId,
      error,
    });
    return [];
  }
}