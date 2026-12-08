import type {
  DevopsNotice,
  IssueRunKind,
  RunStatusPayload,
  StepRun,
  SyntheticDevopsContext,
} from '@issue-resolver/shared';
import {
  RunState,
  StepRunStatus,
  SYNTHETIC_DEVOPS_CONTEXTS,
} from '@issue-resolver/shared';
import type { Db } from '../../db/client';
import type { SyntheticDevopsRunRow } from '../../repositories/step-runs.repo';
import { updateStepRun } from '../../repositories/step-runs.repo';
import { isSessionStale, quietMinutes } from '../../pi/session-liveness';

export async function abortStaleRun(
  db: Db,
  run: StepRun | null | undefined,
  options: { label: IssueRunKind; active: boolean; now: number },
): Promise<void> {
  if (!run || run.status !== StepRunStatus.running || options.active) return;
  if (!isSessionStale(run.updated_at, options.now)) return;
  const minutes = quietMinutes(run.updated_at, options.now);
  const feedback = `${options.label} failed: нет активности ${minutes} мин — прогон прерван`;
  await updateStepRun(db, run.id, { status: StepRunStatus.failed, feedback });
  run.status = StepRunStatus.failed;
  run.feedback = feedback;
}

export function statusFromRun(
  run: StepRun | null | undefined,
  active: boolean,
): RunState | null {
  if (active) return RunState.running;
  if (!run) return null;
  if (run.status === StepRunStatus.success) return RunState.success;
  if (run.status === StepRunStatus.failed) return RunState.failed;
  if (run.status === StepRunStatus.skipped) return RunState.idle;
  return RunState.running;
}

const SYNTHETIC_CONTEXT_VALUES: readonly string[] = SYNTHETIC_DEVOPS_CONTEXTS;

function isSyntheticContext(value: string): value is SyntheticDevopsContext {
  return SYNTHETIC_CONTEXT_VALUES.includes(value);
}

export function syntheticDevopsNotice(
  marker: SyntheticDevopsRunRow | null,
): DevopsNotice | null {
  if (!marker || !isSyntheticContext(marker.context)) return null;
  const reported =
    marker.status === StepRunStatus.failed ||
    marker.status === StepRunStatus.skipped;
  if (!reported) return null;
  const feedback = (marker.feedback ?? '').trim();
  if (!feedback) return null;
  return {
    context: marker.context,
    feedback,
    at: marker.updated_at,
    status: marker.status,
  };
}

export function runStatusPayload(
  run: StepRun | null | undefined,
): RunStatusPayload {
  if (!run) return {};
  const terminal =
    run.status === StepRunStatus.success || run.status === StepRunStatus.failed;
  return {
    runId: run.id,
    runStatus: run.status,
    startedAt: run.created_at,
    ...(terminal ? { finishedAt: run.updated_at } : {}),
    updatedAt: run.updated_at,
    ...(run.feedback ? { feedback: run.feedback } : {}),
  };
}