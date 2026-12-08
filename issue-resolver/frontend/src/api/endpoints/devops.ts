import {
  IssueRunKind,
  RunState,
  StepRunStatus,
  SYNTHETIC_DEVOPS_CONTEXTS,
  type DevopsNotice,
  type RunStatusPayload,
  type StepRunWithLog,
} from '@issue-resolver/shared';
import { isOneOf, isRecord, isString } from '../guards';
import { API_BASE, requestJson } from './http';
import { readStepRun } from './run-state';

export interface DevopsStatus extends RunStatusPayload {
  status: RunState;
  notice?: DevopsNotice;
}

export const DEVOPS_NOTICE_STATUSES: readonly StepRunStatus[] = [
  StepRunStatus.skipped,
  StepRunStatus.failed,
];

function devopsUrl(issueId: string): string {
  return `${API_BASE}/issues/${encodeURIComponent(issueId)}/devops`;
}

function readDevopsNotice(notice: DevopsNotice | undefined): DevopsNotice | null {
  if (!isRecord(notice) || !isString(notice.feedback) || !isString(notice.at)) {
    return null;
  }
  if (!isOneOf(SYNTHETIC_DEVOPS_CONTEXTS, notice.context)) return null;
  return {
    context: notice.context,
    feedback: notice.feedback,
    at: notice.at,
    status: isOneOf(DEVOPS_NOTICE_STATUSES, notice.status)
      ? notice.status
      : StepRunStatus.failed,
  };
}

function withReadNotice(status: DevopsStatus): DevopsStatus {
  const declared = status.notice;
  const notice = readDevopsNotice(declared);
  if (notice) return { ...status, notice };
  if (declared === undefined) return status;
  return { ...status, notice: undefined };
}

export function runDevopsAgent(issueId: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(devopsUrl(issueId), { method: 'POST' });
}

export async function getDevopsStatus(issueId: string): Promise<DevopsStatus> {
  const status = await requestJson<DevopsStatus>(`${devopsUrl(issueId)}/status`);
  return withReadNotice(status);
}

export function getDevopsRun(issueId: string): Promise<StepRunWithLog> {
  return readStepRun(`${devopsUrl(issueId)}/run`, IssueRunKind.devops, 'devops');
}