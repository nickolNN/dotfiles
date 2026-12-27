import {
  StepRunStatus,
  numberOrNull,
  DelegatedChildStatus,
} from '@issue-resolver/shared';
import type { DelegationProgress, PiLiveEvent, ToolUsage } from '@issue-resolver/shared';
import { isRecord } from '../../api/guards';
import { piToolResultText, subagentDelegation } from '../../components/session-view/pi';

export interface AgentActivity {
  /** Tool the agent is blocked in; null means the agent is generating. */
  tool: string | null;
  /**
   * Subagents the delegating tool reported as running, null until it says.
   * Meaningful only while `tool` is `DELEGATING_TOOL`.
   */
  children: number | null;
}

export type IssueAgents = Record<string, AgentActivity>;
export type LiveStreams = Record<string, IssueAgents>;

export const DELEGATING_TOOL = 'subagent';

const IDLE: AgentActivity = { tool: null, children: null };

export function agentKeyOf(stepRunId?: string, agentId?: string): string {
  return `${stepRunId ?? ''}|${agentId ?? ''}`;
}

export function countStreams(agents: IssueAgents | undefined): number {
  if (!agents) return 0;
  let streams = 0;
  for (const activity of Object.values(agents)) {
    if (activity.tool === null) streams += 1;
    else if (activity.tool === DELEGATING_TOOL) {
      streams += activity.children ?? 1;
    }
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
    [issueId]: {
      ...(state[issueId] ?? {}),
      [agentKey]: { tool: toolName, children: null },
    },
  };
}

export function applyToolResult(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
): LiveStreams {
  const agents = state[issueId];
  if (!agents || !(agentKey in agents)) return state;
  return { ...state, [issueId]: { ...agents, [agentKey]: IDLE } };
}

export function applyAgentSeen(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
): LiveStreams {
  const agents = state[issueId];
  if (agents && agentKey in agents) return state;
  return { ...state, [issueId]: { ...(agents ?? {}), [agentKey]: IDLE } };
}

const RUNNING_CHILDREN = /(\d+)\s+running/;

/**
 * The `subagent` tool narrates its parallel children once per tick:
 * `Parallel: 2/3 done, 1 running, 0 pending...`. A mode that narrates no
 * count — one delegated child, a chain — yields null, and the caller then
 * counts the delegation itself.
 */
export function parseRunningChildren(partialText: string): number | null {
  const match = RUNNING_CHILDREN.exec(partialText);
  return match ? Number(match[1]) : null;
}

/**
 * Children generating right now. The structured report the engine attaches is
 * exact; the narrated line is the fallback for a step agent whose extension
 * predates it.
 */
export function runningChildren(
  delegation: DelegationProgress | undefined,
  partialText: string,
): number | null {
  if (!delegation) return parseRunningChildren(partialText);
  return delegation.children.filter(
    (child) => child.status === DelegatedChildStatus.running,
  ).length;
}

export function applyDelegationProgress(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
  partialText: string,
  delegation?: DelegationProgress,
): LiveStreams {
  const children = runningChildren(delegation, partialText);
  const current = state[issueId]?.[agentKey];
  if (children === null || current?.tool !== DELEGATING_TOOL) return state;
  if (current.children === children) return state;
  return {
    ...state,
    [issueId]: {
      ...state[issueId],
      [agentKey]: { ...current, children },
    },
  };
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

export function nestedToolUsageOf(
  result: unknown,
): { usage: ToolUsage | null; malformed: boolean } {
  if (!isRecord(result) || !isRecord(result.usage)) {
    return { usage: null, malformed: false };
  }
  const usage = result.usage;
  const input = numberOrNull(usage.input);
  const output = numberOrNull(usage.output);
  if (input === null && output === null) return { usage: null, malformed: false };
  const counter = (value: unknown): number | null =>
    value === undefined ? 0 : numberOrNull(value);
  const cacheRead = counter(usage.cacheRead);
  const cacheWrite = counter(usage.cacheWrite);
  const totalTokens = counter(usage.totalTokens);
  if (
    input === null ||
    output === null ||
    cacheRead === null ||
    cacheWrite === null ||
    totalTokens === null
  ) {
    return { usage: null, malformed: true };
  }
  return {
    usage: { input, output, cacheRead, cacheWrite, totalTokens },
    malformed: false,
  };
}

export function applyPiEvent(
  state: LiveStreams,
  issueId: string,
  agentKey: string,
  event: PiLiveEvent,
): LiveStreams {
  if (!isRecord(event)) return state;
  if (event.type === 'tool_execution_start') {
    return applyToolUse(
      state,
      issueId,
      agentKey,
      typeof event.toolName === 'string' ? event.toolName : '',
    );
  }
  if (event.type === 'tool_execution_end') {
    return applyToolResult(state, issueId, agentKey);
  }
  if (event.type === 'tool_execution_update' && event.toolName === DELEGATING_TOOL) {
    return applyDelegationProgress(
      state,
      issueId,
      agentKey,
      piToolResultText(event.partialResult),
      subagentDelegation(event.partialResult) ?? undefined,
    );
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
