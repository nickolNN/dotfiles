import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { createRef } from 'react';
import { StepRunStatus } from '@issue-resolver/shared';
import type { PiLiveEvent } from '@issue-resolver/shared';
import { interpretSession } from '../../components/session-view/pi';
import { piText } from '../../test/pi-fixtures';
import StepLogModal from './StepLogModal';
import type { ChatDraftApi } from './chat-drafts';
import type { StepLogIteration, StepLogTarget } from './types';
import type { useAgentChat } from './useAgentChat';

vi.mock('../../components/session-view/pi', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../components/session-view/pi')>();
  return { ...actual, interpretSession: vi.fn(actual.interpretSession) };
});

const LIVE: PiLiveEvent[] = [piText('строка лога')];

function makeTarget(): StepLogTarget {
  return {
    title: 'Шаг',
    attempt: 1,
    status: StepRunStatus.success,
    active: false,
    entries: [],
    live: LIVE,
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

describe('StepLogModal — мемоизация interpretSession', () => {
  it('повторный рендер с теми же массивами не зовёт interpretSession снова', () => {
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
    const callsAfterMount = vi.mocked(interpretSession).mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    rerender(
      <StepLogModal {...props} target={{ ...target, title: 'Другой заголовок' }} />,
    );

    expect(vi.mocked(interpretSession).mock.calls.length).toBe(callsAfterMount);
  });
});
