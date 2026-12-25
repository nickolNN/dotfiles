import { describe, expect, it } from 'vitest';
import {
  addDelegatedUsage,
  agentKeyOf,
  applyAgentSeen,
  applyDelegationProgress,
  applyIssueRunning,
  applyPiEvent,
  applyToolResult,
  applyToolUse,
  clearDelegated,
  countStreams,
  parseExecutors,
  parseRunningChildren,
  runningChildren,
  totalStreams,
  type LiveStreams,
} from './live-streams';
import type { DelegatedChildState } from '@issue-resolver/shared';
import { piToolUpdate, piToolUse } from '../../test/pi-fixtures';

const KEY = agentKeyOf('run-1', 'agent-1');

const childState = (over: Partial<DelegatedChildState>): DelegatedChildState => ({
  agent: 'ir-recon',
  status: 'running',
  turns: 5,
  outputTokens: 1200,
  contextTokens: 9000,
  model: null,
  task: 'task text',
  lastText: '',
  ...over,
});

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

  it('counts the children a delegation reports as running', () => {
    let state = applyToolUse({}, 'issue-1', KEY, 'subagent');
    state = applyDelegationProgress(
      state,
      'issue-1',
      KEY,
      'Parallel: 0/3 done, 3 running, 0 pending...',
    );
    expect(countStreams(state['issue-1'])).toBe(3);
  });

  it('follows the reported children down as they finish', () => {
    let state = applyToolUse({}, 'issue-1', KEY, 'subagent');
    state = applyDelegationProgress(
      state,
      'issue-1',
      KEY,
      'Parallel: 2/3 done, 1 running, 0 pending...',
    );
    expect(countStreams(state['issue-1'])).toBe(1);
    state = applyDelegationProgress(
      state,
      'issue-1',
      KEY,
      'Parallel: 3/3 done, 0 running, 0 pending...',
    );
    expect(countStreams(state['issue-1'])).toBe(0);
  });

  it('keeps one stream when the mode narrates no child count', () => {
    let state = applyToolUse({}, 'issue-1', KEY, 'subagent');
    state = applyDelegationProgress(state, 'issue-1', KEY, '(running...)');
    expect(countStreams(state['issue-1'])).toBe(1);
  });

  it('ignores progress from an agent that is not delegating', () => {
    const state = applyToolUse({}, 'issue-1', KEY, 'bash');
    expect(
      applyDelegationProgress(
        state,
        'issue-1',
        KEY,
        'Parallel: 0/3 done, 3 running, 0 pending...',
      ),
    ).toBe(state);
  });

  it('reuses state when the reported count did not move', () => {
    let state = applyToolUse({}, 'issue-1', KEY, 'subagent');
    state = applyDelegationProgress(
      state,
      'issue-1',
      KEY,
      'Parallel: 1/4 done, 3 running, 0 pending...',
    );
    expect(
      applyDelegationProgress(
        state,
        'issue-1',
        KEY,
        'Parallel: 2/4 done, 3 running, 0 pending...',
      ),
    ).toBe(state);
  });

  it('resets the child count when the delegation returns', () => {
    let state = applyToolUse({}, 'issue-1', KEY, 'subagent');
    state = applyDelegationProgress(
      state,
      'issue-1',
      KEY,
      'Parallel: 0/3 done, 3 running, 0 pending...',
    );
    state = applyToolResult(state, 'issue-1', KEY);
    expect(countStreams(state['issue-1'])).toBe(1);
  });

  it('raises the count through a pi event of a delegated tool', () => {
    let state = applyPiEvent({}, 'issue-1', KEY, piToolUse('call-1', 'subagent', {}));
    state = applyPiEvent(
      state,
      'issue-1',
      KEY,
      piToolUpdate('call-1', 'subagent', 'Parallel: 0/3 done, 3 running, 0 pending...'),
    );
    expect(totalStreams(state)).toBe(3);
  });

  it('parses the running count out of a narration line', () => {
    expect(
      parseRunningChildren('Parallel: 2/3 done, 1 running, 0 pending...'),
    ).toBe(1);
    expect(
      parseRunningChildren('Parallel: 0/3 done, 0 running, 3 pending...'),
    ).toBe(0);
    expect(parseRunningChildren('(running...)')).toBeNull();
  });

  it('prefers the roster over the narrated line', () => {
    expect(
      runningChildren(
        {
          mode: 'parallel',
          dropped: 0,
          children: [
            childState({ status: 'running' }),
            childState({ agent: 'ir-viewer', status: 'completed' }),
            childState({ agent: 'ir-spec', status: 'pending' }),
          ],
        },
        'Parallel: 1/3 done, 1 running, 1 pending...',
      ),
    ).toBe(1);
  });

  it('raises the count through a roster carried by a pi event', () => {
    const rawChild = (child: DelegatedChildState) => ({
      agent: child.agent,
      status: child.status,
      model: child.model,
      task: child.task,
      usage: {
        turns: child.turns,
        output: child.outputTokens,
        contextTokens: child.contextTokens,
      },
      messages: [],
    });
    let state = applyPiEvent({}, 'issue-1', KEY, piToolUse('call-1', 'subagent', {}));
    state = applyPiEvent(
      state,
      'issue-1',
      KEY,
      piToolUpdate('call-1', 'subagent', 'Parallel: 0/3 done, 3 running, 0 pending...', {
        mode: 'parallel',
        results: [
          rawChild(childState({})),
          rawChild(childState({ agent: 'ir-viewer' })),
          rawChild(childState({ agent: 'ir-spec' })),
        ],
      }),
    );
    expect(totalStreams(state)).toBe(3);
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
