import { describe, expect, it } from 'vitest';
import {
  agentKeyOf,
  applyAgentSeen,
  applyIssueRunning,
  applyToolResult,
  applyToolUse,
  countStreams,
  totalStreams,
  type LiveStreams,
} from './live-streams';

const KEY = agentKeyOf('run-1', 'agent-1');

describe('live streams', () => {
  it('counts a generating agent as one stream', () => {
    const state = applyAgentSeen({}, 'issue-1', KEY);
    expect(countStreams(state['issue-1'])).toBe(1);
  });

  it('does not count an agent busy in a non-delegating tool', () => {
    let state = applyAgentSeen({}, 'issue-1', KEY);
    state = applyToolUse(state, 'issue-1', KEY, 'bash');
    expect(countStreams(state['issue-1'])).toBe(0);
  });

  it('counts a delegating agent as the single child stream', () => {
    let state = applyAgentSeen({}, 'issue-1', KEY);
    state = applyToolUse(state, 'issue-1', KEY, 'subagent');
    expect(countStreams(state['issue-1'])).toBe(1);
  });

  it('returns the agent to generating when the tool finishes', () => {
    let state = applyToolUse({}, 'issue-1', KEY, 'bash');
    state = applyToolResult(state, 'issue-1', KEY);
    expect(countStreams(state['issue-1'])).toBe(1);
  });

  it('sums agents of one issue and across issues', () => {
    let state: LiveStreams = applyAgentSeen({}, 'issue-1', KEY);
    state = applyAgentSeen(state, 'issue-1', agentKeyOf('run-2', 'agent-2'));
    state = applyAgentSeen(state, 'issue-2', agentKeyOf('run-3', 'agent-3'));
    expect(countStreams(state['issue-1'])).toBe(2);
    expect(totalStreams(state)).toBe(3);
  });

  it('drops every agent of an issue that stopped running', () => {
    let state = applyAgentSeen({}, 'issue-1', KEY);
    state = applyIssueRunning(state, 'issue-1', false);
    expect(countStreams(state['issue-1'])).toBe(0);
    expect(totalStreams(state)).toBe(0);
  });

  it('ignores a tool result for an unknown agent', () => {
    const state = applyAgentSeen({}, 'issue-1', KEY);
    expect(applyToolResult(state, 'issue-1', 'other')).toBe(state);
  });
});
