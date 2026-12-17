import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { createRef } from 'react';
import { StepRunStatus } from '@issue-resolver/shared';
import type { SessionEvent } from '../../api/session-events';
import { analyzeEvents } from '../../components/session-view/analyze';
import StepLogModal from './StepLogModal';
import type { ChatDraftApi } from './chat-drafts';
import type { StepLogIteration, StepLogTarget } from './types';
import type { useAgentChat } from './useAgentChat';

vi.mock('../../components/session-view/analyze', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../components/session-view/analyze')
    >();
  return { ...actual, analyzeEvents: vi.fn(actual.analyzeEvents) };
});

const EVENTS: SessionEvent[] = [{ type: 'text', text: 'строка лога' }];

function makeTarget(): StepLogTarget {
  return {
    title: 'Шаг',
    attempt: 1,
    status: StepRunStatus.success,
    active: false,
    events: EVENTS,
    stats: null,
    stdout: '',
    stderr: '',
    report: null,
    startedAt: undefined,
    sessionId: 'session-1',
  };
}

const ITERATION: StepLogIteration = {
  id: null,
  aborting: false,
  abortError: null,
  onAbort: vi.fn(),
};

const DRAFT: ChatDraftApi = {
  text: '',
  sendMode: 'prompt',
  setText: vi.fn(),
  setSendMode: vi.fn(),
};

const CHAT = { recallQueued: vi.fn() } as unknown as ReturnType<
  typeof useAgentChat
>;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('StepLogModal — мемоизация analyzeEvents', () => {
  it('повторный рендер с тем же массивом событий не зовёт analyzeEvents снова', () => {
    const target = makeTarget();
    const props = {
      target,
      iteration: ITERATION,
      chat: CHAT,
      draft: DRAFT,
      onClose: vi.fn(),
      scrollRef: createRef<HTMLDivElement>(),
      onScroll: vi.fn(),
    };
    const { rerender } = render(<StepLogModal {...props} />);
    const callsAfterMount = vi.mocked(analyzeEvents).mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    rerender(
      <StepLogModal {...props} target={{ ...target, title: 'Другой заголовок' }} />,
    );

    expect(vi.mocked(analyzeEvents).mock.calls.length).toBe(callsAfterMount);
  });
});