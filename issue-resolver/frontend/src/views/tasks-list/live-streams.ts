import { StepRunStatus, numberOrNull } from '@issue-resolver/shared';
import { isRecord } from '../../api/guards';
import type { SessionEvent } from '../../api/session-events';

export type IssueAgents = Record<string, string | null>;
export type LiveStreams = Record<string, IssueAgents>;

export const DELEGATING_TOOL = 'subagent';

export function agentKeyOf(stepRunId?: string, agentId?: string): string {
  return `${stepRunId ?? ''}|${agentId ?? ''}`;
}

export function countStreams(agents: IssueAgents | undefined): number {
  if (!agents) return 0;
  let streams = 0;
  for (const tool of Object.values(agents)) {
    if (tool === null || tool === DELEGATING_TOOL) streams += 1;
  }
  return streams;
}

export function totalStreams(state: LiveStreams): number {
  let total = 0;
  for (const agents of Object.values(state)) total += countStreams(agents);
  return total;
}

export function applyToolUse(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
  toolName: string,
): LiveStreams {
  return {
    ...state,
    [issueId]: { ...(state[issueId] ?? {}), [agentKey]: toolName },
  };
}

export function applyToolResult(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
): LiveStreams {
  const agents = state[issueId];
  if (!agents || !(agentKey in agents)) return state;
  return { ...state, [issueId]: { ...agents, [agentKey]: null } };
}

export function applyAgentSeen(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
): LiveStreams {
  const agents = state[issueId];
  if (agents && agentKey in agents) return state;
  return { ...state, [issueId]: { ...(agents ?? {}), [agentKey]: null } };
}

export interface DelegatedTotals {
  tokens: number;
  calls: number;
  malformed: number;
}

export type DelegatedByIssue = Record<string, DelegatedTotals>;

export function addDelegatedUsage(
  state: DelegatedByIssue,
  issueId: string,
  usage: { totalTokens: number } | undefined,
  malformed = false,
): DelegatedByIssue {
  if (!usage && !malformed) return state;
  const current = state[issueId] ?? { tokens: 0, calls: 0, malformed: 0 };
  return {
    ...state,
    [issueId]: {
      tokens: current.tokens + (usage?.totalTokens ?? 0),
      calls: current.calls + (usage ? 1 : 0),
      malformed: current.malformed + (malformed ? 1 : 0),
    },
  };
}

export function clearDelegated(
  state: DelegatedByIssue,
  issueId: string,
): DelegatedByIssue {
  if (!state[issueId]) return state;
  const next = { ...state };
  delete next[issueId];
  return next;
}

export function applySessionEvent(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
  event: SessionEvent,
): LiveStreams {
  if (event.type === 'tool_use') {
    return applyToolUse(state, issueId, agentKey, event.toolName);
  }
  if (event.type === 'tool_result') {
    return applyToolResult(state, issueId, agentKey);
  }
  return applyAgentSeen(state, issueId, agentKey);
}

export function isRunningStatus(data: string | undefined): boolean {
  try {
    const parsed: unknown = JSON.parse(data ?? '');
    return isRecord(parsed) && parsed.status === StepRunStatus.running;
  } catch {
    return false;
  }
}

export function parseExecutors(data: string | undefined): number | null {
  try {
    const parsed: unknown = JSON.parse(data ?? '');
    if (!isRecord(parsed)) return null;
    const value = numberOrNull(parsed.executors);
    return value !== null && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function applyIssueRunning(
  state: LiveStreams,
  issueId: string,
  running: boolean,
): LiveStreams {
  if (running) return state[issueId] ? state : { ...state, [issueId]: {} };
  if (!state[issueId]) return state;
  const next = { ...state };
  delete next[issueId];
  return next;
}
