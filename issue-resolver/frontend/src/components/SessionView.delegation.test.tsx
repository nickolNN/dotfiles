import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { DelegationProgress, PiLiveEvent } from '@issue-resolver/shared';
import { subagentDelegation } from './session-view/pi';
import { piToolUpdate, piToolUse } from '../test/pi-fixtures';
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

function rawChild(child: DelegationProgress['children'][number]): Record<string, unknown> {
  return {
    agent: child.agent,
    status: child.status,
    model: child.model,
    task: child.task,
    usage: {
      turns: child.turns,
      output: child.outputTokens,
      contextTokens: child.contextTokens,
    },
    messages: [
      { role: 'assistant', content: [{ type: 'text', text: child.lastText }] },
    ],
  };
}

function subagentUpdate(
  toolCallId: string,
  partialText: string,
  children: DelegationProgress['children'],
  mode: string | null = 'parallel',
  extraRaw = 0,
): PiLiveEvent {
  const results = children.map(rawChild);
  for (let i = 0; i < extraRaw; i += 1) {
    results.push(rawChild({ ...children[0], agent: `extra-${i}` }));
  }
  return piToolUpdate(toolCallId, 'subagent', partialText, { mode, results });
}

const events: PiLiveEvent[] = [
  piToolUse('call-1', 'subagent', { tasks: [] }),
  subagentUpdate('call-1', 'Parallel: 1/2 done, 1 running, 0 pending...', roster.children),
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
    expect(screen.getByTestId('delegation-summary')).toHaveTextContent('параллельно');
  });

  it('falls back to the narrated line when no child was reported', () => {
    render(
      <SessionView
        events={[
          piToolUse('call-2', 'subagent', {}),
          subagentUpdate('call-2', 'Too many parallel tasks (12). Max is 8.', [], null),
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
          piToolUse('call-3', 'subagent', {}),
          subagentUpdate(
            'call-3',
            'Parallel: 0/10 done, 10 running, 0 pending...',
            roster.children,
            'parallel',
            8,
          ),
        ]}
      />,
    );

    expect(screen.getByTestId('delegation-dropped')).toHaveTextContent('2');
  });
});

describe('subagentDelegation — разбор partialResult.details', () => {
  it('accepts a roster the engine produced', () => {
    const delegation = subagentDelegation({
      content: [{ type: 'text', text: 'Parallel: 1/2 done' }],
      details: { mode: 'parallel', results: roster.children.map(rawChild) },
    });
    expect(delegation).not.toBeNull();
    expect(delegation?.children).toHaveLength(2);
    expect(delegation?.children[0].agent).toBe('ir-recon');
    expect(delegation?.children[0].outputTokens).toBe(3400);
  });

  it('coerces non-number counters to zero rather than dropping the child', () => {
    const delegation = subagentDelegation({
      details: {
        mode: 'parallel',
        results: [{ ...rawChild(roster.children[0]), usage: { turns: 'seven' } }],
      },
    });
    expect(delegation?.children).toHaveLength(1);
    expect(delegation?.children[0].turns).toBe(0);
  });

  it('rejects a child status the extension cannot return', () => {
    const delegation = subagentDelegation({
      details: {
        mode: 'parallel',
        results: [{ ...rawChild(roster.children[0]), status: 'teleporting' }],
      },
    });
    expect(delegation?.children).toHaveLength(0);
  });

  it('returns null when there is no structured results array', () => {
    expect(
      subagentDelegation({ content: [{ type: 'text', text: 'Parallel: 1/2 done' }] }),
    ).toBeNull();
  });
});
