import { SESSION_HEARTBEAT_MS, StepRunStatus } from '@issue-resolver/shared';
import { createActiveRuns } from '../../util/active-runs';

const activeManagerRuns = createActiveRuns();

export const MANAGER_RUN_HEARTBEAT_MS = SESSION_HEARTBEAT_MS;

const lastManagerOutcome = new Map<string, StepRunStatus>();

export function isManagerRunActive(issueId: string): boolean {
  return activeManagerRuns.has(issueId);
}

export function markManagerRunActive(issueId: string): void {
  activeManagerRuns.add(issueId);
}

export function unmarkManagerRunActive(issueId: string): void {
  activeManagerRuns.delete(issueId);
}

export function lastManagerFailed(issueId: string): boolean {
  return lastManagerOutcome.get(issueId) === StepRunStatus.failed;
}

export function recordManagerOutcome(issueId: string, failed: boolean): void {
  if (failed) {
    lastManagerOutcome.set(issueId, StepRunStatus.failed);
    return;
  }
  lastManagerOutcome.delete(issueId);
}