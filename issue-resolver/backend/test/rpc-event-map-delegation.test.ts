import { describe, expect, it } from 'vitest';
import { mapStatelessEvent } from '../src/pi/rpc-event-map';
import type { RpcEvent } from '../src/pi/rpc-events';
import type { DelegationProgress } from '@issue-resolver/shared';

const child = (over: Record<string, unknown> = {}) => ({
  agent: 'ir-recon',
  agentSource: 'project',
  task: 'Read the repo and list every Material import',
  status: 'running',
  exitCode: null,
  messages: [
    { role: 'user', content: 'task text' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'opening package.json' },
        { type: 'toolCall', id: 't1', name: 'read', arguments: {} },
      ],
    },
  ],
  stderr: '',
  usage: {
    input: 1200,
    output: 340,
    cacheRead: 90,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 1540,
    turns: 7,
  },
  model: 'qwen-max',
  ...over,
});

const updateEvent = (details: unknown): RpcEvent => ({
  type: 'tool_execution_update',
  toolCallId: 'call-1',
  toolName: 'subagent',
  args: {},
  partialResult: {
    content: [
      { type: 'text', text: 'Parallel: 0/3 done, 3 running, 0 pending...' },
    ],
    details,
  },
});

function delegationOf(event: RpcEvent): DelegationProgress | undefined {
  const mapped = mapStatelessEvent(event);
  if (mapped?.type !== 'tool_update') throw new Error('expected tool_update');
  return mapped.delegation;
}

const details = (mode: string, results: unknown[]): Record<string, unknown> => ({
  mode,
  results,
  isError: false,
});

describe('subagent delegation in tool_update', () => {
  it('keeps the narrated line the event had before', () => {
    const mapped = mapStatelessEvent(
      updateEvent(details('parallel', [child()])),
    );
    expect(mapped).toMatchObject({
      type: 'tool_update',
      toolName: 'subagent',
      partialText: 'Parallel: 0/3 done, 3 running, 0 pending...',
    });
  });

  it('carries the child roster the extension reports', () => {
    expect(delegationOf(updateEvent(details('parallel', [child()])))).toEqual({
      mode: 'parallel',
      dropped: 0,
      children: [
        {
          agent: 'ir-recon',
          status: 'running',
          turns: 7,
          outputTokens: 340,
          contextTokens: 1540,
          model: 'qwen-max',
          task: 'Read the repo and list every Material import',
          lastText: 'opening package.json',
        },
      ],
    });
  });

  it('never copies the child transcript', () => {
    const json = JSON.stringify(
      delegationOf(updateEvent(details('parallel', [child()]))),
    );
    expect(json).not.toContain('toolCall');
    expect(json).not.toContain('task text');
  });

  it('shows the newest assistant text of a finished child', () => {
    const delegation = delegationOf(
      updateEvent(
        details('parallel', [
          child({
            agent: 'ir-viewer',
            status: 'completed',
            messages: [
              { role: 'assistant', content: [{ type: 'text', text: 'first' }] },
              { role: 'assistant', content: [{ type: 'text', text: 'last' }] },
            ],
          }),
        ]),
      ),
    );
    expect(delegation?.children[0]).toMatchObject({
      agent: 'ir-viewer',
      status: 'completed',
      lastText: 'last',
    });
  });

  it('shortens a long task and a long reply', () => {
    const delegation = delegationOf(
      updateEvent(
        details('single', [
          child({
            task: 'x'.repeat(400),
            messages: [
              {
                role: 'assistant',
                content: [{ type: 'text', text: 'y'.repeat(400) }],
              },
            ],
          }),
        ]),
      ),
    );
    const [entry] = delegation?.children ?? [];
    expect(entry.task).toHaveLength(90);
    expect(entry.task.endsWith('…')).toBe(true);
    expect(entry.lastText).toHaveLength(160);
    expect(entry.lastText.startsWith('…')).toBe(true);
  });

  it('reports children it dropped instead of hiding them', () => {
    const delegation = delegationOf(
      updateEvent(
        details('parallel', Array.from({ length: 10 }, (_v, i) =>
          child({ agent: `a-${i}` }),
        )),
      ),
    );
    expect(delegation?.children).toHaveLength(8);
    expect(delegation?.dropped).toBe(2);
  });

  it('drops a child whose status is not one the extension can return', () => {
    const delegation = delegationOf(
      updateEvent(details('parallel', [child({ status: 'teleporting' })])),
    );
    expect(delegation?.children).toEqual([]);
    expect(delegation?.dropped).toBe(1);
  });

  it('leaves the event untouched when the tool is not delegating', () => {
    const mapped = mapStatelessEvent({
      type: 'tool_execution_update',
      toolCallId: 'call-9',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: '2 files' }] },
    });
    expect(mapped).toEqual({
      type: 'tool_update',
      toolCallId: 'call-9',
      toolName: 'bash',
      partialText: '2 files',
    });
  });

  it('tolerates a partial result with no details at all', () => {
    expect(delegationOf(updateEvent(undefined))).toBeUndefined();
    expect(delegationOf(updateEvent({ mode: 'parallel' }))).toBeUndefined();
  });
});
