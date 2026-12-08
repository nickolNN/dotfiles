import { describe, expect, it } from 'vitest';
import {
  addDelegatedUsage,
  agentKeyOf,
  applyAgentSeen,
  applyIssueRunning,
  applyToolResult,
  applyToolUse,
  clearDelegated,
  countStreams,
  parseExecutors,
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

describe('plan executors', () => {
  it('reads the width a stage reported', () => {
    expect(parseExecutors(JSON.stringify({ status: 'running', executors: 3 }))).toBe(3);
  });

  it('returns null when no width was reported', () => {
    expect(parseExecutors(JSON.stringify({ status: 'running' }))).toBeNull();
    expect(parseExecutors('running')).toBeNull();
    expect(parseExecutors(undefined)).toBeNull();
  });

  it('rejects a non-positive width', () => {
    expect(parseExecutors(JSON.stringify({ executors: 0 }))).toBeNull();
    expect(parseExecutors(JSON.stringify({ executors: -2 }))).toBeNull();
  });
});

describe('delegated usage', () => {
  it('accumulates tokens and calls across delegations', () => {
    let state = addDelegatedUsage({}, 'issue-1', { totalTokens: 150 });
    state = addDelegatedUsage(state, 'issue-1', { totalTokens: 40 });
    expect(state['issue-1']).toEqual({ tokens: 190, calls: 2, malformed: 0 });
  });

  it('ignores a tool result without usage', () => {
    const state = addDelegatedUsage({}, 'issue-1', { totalTokens: 10 });
    expect(addDelegatedUsage(state, 'issue-1', undefined)).toBe(state);
  });

  it('keeps issues apart', () => {
    let state = addDelegatedUsage({}, 'issue-1', { totalTokens: 10 });
    state = addDelegatedUsage(state, 'issue-2', { totalTokens: 20 });
    expect(state['issue-1']).toEqual({ tokens: 10, calls: 1, malformed: 0 });
    expect(state['issue-2']).toEqual({ tokens: 20, calls: 1, malformed: 0 });
  });

  it('counts an unreadable report instead of folding it into zero tokens', () => {
    const state = addDelegatedUsage({}, 'issue-1', undefined, true);
    expect(state['issue-1']).toEqual({ tokens: 0, calls: 0, malformed: 1 });
  });

  it('keeps counted calls and unreadable reports apart', () => {
    let state = addDelegatedUsage({}, 'issue-1', { totalTokens: 30 });
    state = addDelegatedUsage(state, 'issue-1', undefined, true);
    expect(state['issue-1']).toEqual({ tokens: 30, calls: 1, malformed: 1 });
  });

  it('clears one issue when its next step starts', () => {
    let state = addDelegatedUsage({}, 'issue-1', { totalTokens: 10 });
    state = addDelegatedUsage(state, 'issue-2', { totalTokens: 20 });
    state = clearDelegated(state, 'issue-1');
    expect(state['issue-1']).toBeUndefined();
    expect(state['issue-2']).toEqual({ tokens: 20, calls: 1, malformed: 0 });
  });
});
