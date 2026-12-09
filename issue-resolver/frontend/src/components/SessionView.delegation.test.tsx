import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { DelegationProgress, SessionEvent } from '@issue-resolver/shared';
import { parseSessionEvent } from '../api/sse/guards';
import SessionView from './SessionView';

afterEach(cleanup);

const roster: DelegationProgress = {
  mode: 'parallel',
  dropped: 0,
  children: [
    {
      agent: 'ir-recon',
      status: 'running',
      turns: 7,
      outputTokens: 3400,
      contextTokens: 15400,
      model: 'qwen-max',
      task: 'Read the repo and list every Material import',
      lastText: 'opening package.json',
    },
    {
      agent: 'ir-viewer',
      status: 'completed',
      turns: 4,
      outputTokens: 900,
      contextTokens: 5200,
      model: null,
      task: 'Describe the screenshot',
      lastText: 'a form with three fields',
    },
  ],
};

const events: SessionEvent[] = [
  {
    type: 'tool_use',
    toolCallId: 'call-1',
    toolName: 'subagent',
    args: { tasks: [] },
  },
  {
    type: 'tool_update',
    toolCallId: 'call-1',
    toolName: 'subagent',
    partialText: 'Parallel: 1/2 done, 1 running, 0 pending...',
    delegation: roster,
  },
];

describe('SessionView — roster of subagent children', () => {
  it('shows each child with its status instead of the narrated line', () => {
    render(<SessionView events={events} />);

    const block = screen.getByTestId('delegation-block');
    expect(screen.queryByTestId('tool-partial-subagent')).toBeNull();
    expect(block).toHaveTextContent('ir-recon');
    expect(block).toHaveTextContent('ir-viewer');
    expect(block).toHaveTextContent('1/2');
    expect(block).toHaveTextContent('opening package.json');
    expect(
      screen.getAllByTestId('delegation-child').map((node) => node.dataset.status),
    ).toEqual(['running', 'completed']);
  });

  it('names the delegation mode', () => {
    render(<SessionView events={events} />);
    expect(screen.getByTestId('delegation-summary')).toHaveTextContent(
      'параллельно',
    );
  });

  it('falls back to the narrated line when no child was reported', () => {
    render(
      <SessionView
        events={[
          {
            type: 'tool_use',
            toolCallId: 'call-2',
            toolName: 'subagent',
            args: {},
          },
          {
            type: 'tool_update',
            toolCallId: 'call-2',
            toolName: 'subagent',
            partialText: 'Too many parallel tasks (12). Max is 8.',
            delegation: { mode: null, children: [], dropped: 0 },
          },
        ]}
      />,
    );

    expect(screen.queryByTestId('delegation-block')).toBeNull();
    expect(screen.getByTestId('tool-partial-subagent')).toHaveTextContent(
      'Too many parallel tasks',
    );
  });

  it('reports children the engine dropped from the roster', () => {
    render(
      <SessionView
        events={[
          {
            type: 'tool_use',
            toolCallId: 'call-3',
            toolName: 'subagent',
            args: {},
          },
          {
            type: 'tool_update',
            toolCallId: 'call-3',
            toolName: 'subagent',
            partialText: 'Parallel: 0/10 done, 10 running, 0 pending...',
            delegation: { ...roster, dropped: 8 },
          },
        ]}
      />,
    );

    expect(screen.getByTestId('delegation-dropped')).toHaveTextContent('8');
  });
});

describe('guards — tool_update.delegation', () => {
  it('accepts a roster the engine produced', () => {
    expect(parseSessionEvent(events[1])).not.toBeNull();
  });

  it('rejects a child whose counters are not numbers', () => {
    const broken = {
      type: 'tool_update',
      toolCallId: 'call-1',
      toolName: 'subagent',
      partialText: 'Parallel: 1/2 done, 1 running, 0 pending...',
      delegation: {
        mode: 'parallel',
        dropped: 0,
        children: [{ ...roster.children[0], turns: 'seven' }],
      },
    };
    expect(parseSessionEvent(broken)).toBeNull();
  });

  it('rejects a child status the extension cannot return', () => {
    const broken = {
      type: 'tool_update',
      toolCallId: 'call-1',
      toolName: 'subagent',
      partialText: 'Parallel: 1/2 done, 1 running, 0 pending...',
      delegation: {
        mode: 'parallel',
        dropped: 0,
        children: [{ ...roster.children[0], status: 'teleporting' }],
      },
    };
    expect(parseSessionEvent(broken)).toBeNull();
  });

  it('still accepts an update with no delegation at all', () => {
    expect(
      parseSessionEvent({
        type: 'tool_update',
        toolCallId: 'call-1',
        toolName: 'subagent',
        partialText: 'Parallel: 1/2 done, 1 running, 0 pending...',
      }),
    ).not.toBeNull();
  });
});
