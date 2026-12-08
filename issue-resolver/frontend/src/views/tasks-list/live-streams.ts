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
