import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { PiLiveEvent } from '@issue-resolver/shared';
import { useManagerChat } from './useManagerChat';
import { ndjsonResponse, piQuestion, piText, piThinking } from '../../test/pi-fixtures';
import {
  askManager,
  getManagerChat,
  sendManagerUiResponse,
  type ManagerChat,
} from '../../api/client';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  askManager: vi.fn(),
  getManagerChat: vi.fn(),
  sendManagerUiResponse: vi.fn(),
}));

const ASK_RUN_ID = 'issue.issue-1.manager-ask';

function makeChat(overrides: Partial<ManagerChat> = {}): ManagerChat {
  return {
    id: 'chat-1',
    question: 'Что сделано?',
    answer: 'Всё готово.',
    status: 'success',
    ask_run_id: ASK_RUN_ID,
    model: null,
    sessionId: null,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    ...overrides,
  };
}

const PROPOSE_EVENT: PiLiveEvent = piQuestion('q-1', 'confirm', 'Предложить итерацию', {
  message: 'Нужно доделать тесты.',
});

function renderChat(initialEvents: Record<string, PiLiveEvent[]> = {}) {
  let liveEventsByRun = initialEvents;
  const onIterationCreated = vi.fn();
  const hook = renderHook(() =>
    useManagerChat({
      issueId: 'issue-1',
      liveEventsByRun,
      onIterationCreated,
    }),
  );
  return {
    ...hook,
    onIterationCreated,
    setEvents(next: Record<string, PiLiveEvent[]>) {
      liveEventsByRun = next;
      hook.rerender();
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ndjsonResponse([])));
  vi.mocked(getManagerChat).mockResolvedValue({ chats: [], active: false, pending_proposal: null });
  vi.mocked(askManager).mockResolvedValue({
    ok: true,
    askRunId: ASK_RUN_ID,
    chatId: 'chat-1',
  });
  vi.mocked(sendManagerUiResponse).mockResolvedValue({
    ok: true,
    responded: true,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('useManagerChat', () => {
  it('загружает историю на маунте и знает askRunId', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat()],
      active: false,
      pending_proposal: null,
    });
    const { result } = renderChat();

    await waitFor(() => expect(result.current.chats).toHaveLength(1));
    expect(result.current.active).toBe(false);
    expect(result.current.askRunId).toBe(ASK_RUN_ID);
    expect(getManagerChat).toHaveBeenCalledWith('issue-1');
  });

  it('ask не отправляет вопрос, пока есть активный', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });
    const { result } = renderChat();
    await waitFor(() => expect(result.current.active).toBe(true));

    let sent = true;
    await act(async () => {
      sent = await result.current.ask('Ещё вопрос?');
    });
    expect(sent).toBe(false);
    expect(askManager).not.toHaveBeenCalled();
  });

  it('ask успешен: activeAskRunId выставлен, ошибка очищена', async () => {
    const { result } = renderChat();
    await waitFor(() => expect(getManagerChat).toHaveBeenCalled());
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });

    await act(async () => {
      await result.current.ask('Как дела?');
    });
    expect(askManager).toHaveBeenCalledWith('issue-1', 'Как дела?');
    expect(result.current.activeAskRunId).toBe(ASK_RUN_ID);
    expect(result.current.active).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('ask ошибка показывается пользователю', async () => {
    vi.mocked(askManager).mockRejectedValue(
      new Error('manager ask already active'),
    );
    const { result } = renderChat();
    await waitFor(() => expect(getManagerChat).toHaveBeenCalled());

    await act(async () => {
      await result.current.ask('Как дела?');
    });
    expect(result.current.error).toBe('manager ask already active');
    expect(result.current.activeAskRunId).toBeNull();
  });

  it('streamingAnswer склеивает text-события', async () => {
    const { result } = renderChat({
      [ASK_RUN_ID]: [piText('Раз. '), piThinking('думаю'), piText('Два.')],
    });
    await waitFor(() => expect(result.current.streamingAnswer).toBe('Раз. Два.'));
  });

  it('ask отделяет новый ход от событий предыдущего в том же буфере', async () => {
    const { result, setEvents } = renderChat({
      [ASK_RUN_ID]: [piText('Старый ответ. ')],
    });
    await waitFor(() => expect(getManagerChat).toHaveBeenCalled());
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });

    await act(async () => {
      await result.current.ask('Новый вопрос?');
    });
    setEvents({
      [ASK_RUN_ID]: [piText('Старый ответ. '), piText('Новый кусок')],
    });

    await waitFor(() =>
      expect(result.current.streamingAnswer).toBe('Новый кусок'),
    );
    expect(result.current.turnEvents).toHaveLength(1);
    expect(result.current.askedQuestion).toBe('Новый вопрос?');
  });

  it('respondPropose подтверждает, зовёт onIterationCreated и скрывает propose', async () => {
    vi.mocked(sendManagerUiResponse).mockResolvedValue({
      ok: true,
      responded: true,
      iterationId: 'iter-9',
    });
    const { result, onIterationCreated } = renderChat({
      [ASK_RUN_ID]: [PROPOSE_EVENT],
    });
    await waitFor(() => expect(result.current.pendingPropose).not.toBeNull());

    await act(async () => {
      await result.current.respondPropose({ confirmed: true });
    });
    expect(sendManagerUiResponse).toHaveBeenCalledWith('issue-1', {
      id: 'q-1',
      confirmed: true,
    });
    expect(onIterationCreated).toHaveBeenCalledWith('iter-9');
    await waitFor(() => expect(result.current.pendingPropose).toBeNull());
  });

  it('respondPropose ошибка оставляет propose доступным', async () => {
    vi.mocked(sendManagerUiResponse).mockRejectedValue(
      new Error('issue not found'),
    );
    const { result, onIterationCreated } = renderChat({
      [ASK_RUN_ID]: [PROPOSE_EVENT],
    });
    await waitFor(() => expect(result.current.pendingPropose).not.toBeNull());

    await act(async () => {
      await result.current.respondPropose({ confirmed: true });
    });
    expect(result.current.error).toBe('issue not found');
    expect(result.current.pendingPropose).not.toBeNull();
    expect(onIterationCreated).not.toHaveBeenCalled();
  });

  it('pending_proposal с сервера делает propose доступным без SSE', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [],
      active: false,
      pending_proposal: {
        id: 'q-9',
        title: 'Предложить итерацию',
        message: 'Нужно доделать тесты.',
      },
    });
    const { result } = renderChat();

    await waitFor(() => expect(result.current.pendingPropose).not.toBeNull());
    expect(result.current.pendingPropose).toMatchObject({
      type: 'question',
      id: 'q-9',
      method: 'confirm',
      title: 'Предложить итерацию',
      message: 'Нужно доделать тесты.',
    });
  });

  it('отвеченный pending_proposal больше не показывается', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [],
      active: false,
      pending_proposal: {
        id: 'q-9',
        title: 'Предложить итерацию',
        message: 'Нужно доделать тесты.',
      },
    });
    const { result } = renderChat();
    await waitFor(() => expect(result.current.pendingPropose).not.toBeNull());

    await act(async () => {
      await result.current.respondPropose({ confirmed: true });
    });
    expect(sendManagerUiResponse).toHaveBeenCalledWith('issue-1', {
      id: 'q-9',
      confirmed: true,
    });
    await waitFor(() => expect(result.current.pendingPropose).toBeNull());
  });

  it('живое SSE-событие приоритетнее pending_proposal', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [],
      active: false,
      pending_proposal: {
        id: 'q-9',
        title: 'Предложить итерацию',
        message: 'Серверное предложение.',
      },
    });
    const { result } = renderChat({ [ASK_RUN_ID]: [PROPOSE_EVENT] });

    await waitFor(() => expect(result.current.pendingPropose?.id).toBe('q-1'));
  });

  it('pending_proposal null не создаёт propose', async () => {
    const { result } = renderChat();
    await waitFor(() => expect(getManagerChat).toHaveBeenCalled());

    expect(result.current.pendingPropose).toBeNull();
  });
});