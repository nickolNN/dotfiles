import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { PiLiveEvent } from '@issue-resolver/shared';
import ManagerChatModal from './ManagerChatModal';
import {
  askManager,
  getManagerChat,
  sendManagerUiResponse,
  type ManagerChat,
} from '../../api/client';
import {
  ndjsonResponse,
  piEntryText,
  piQuestion,
  piText,
  piUsage,
} from '../../test/pi-fixtures';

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

function stubHistory(entries: unknown[]): void {
  vi.stubGlobal('fetch', vi.fn(async () => ndjsonResponse(entries)));
}

function renderModal(
  props: {
    liveEventsByRun?: Record<string, PiLiveEvent[]>;
  } = {},
) {
  const onClose = vi.fn();
  const onIterationCreated = vi.fn();
  render(
    <ManagerChatModal
      issueId="issue-1"
      liveEventsByRun={props.liveEventsByRun ?? {}}
      onClose={onClose}
      onIterationCreated={onIterationCreated}
    />,
  );
  return { onClose, onIterationCreated };
}

beforeEach(() => {
  stubHistory([]);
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

describe('ManagerChatModal', () => {
  it('показывает историю вопросов и ответов', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat()],
      active: false,
      pending_proposal: null,
    });
    renderModal();

    const history = await screen.findByTestId('manager-chat-scroll');
    await waitFor(() =>
      expect(within(history).getByTestId('manager-chat-question')).toHaveTextContent(
        'Что сделано?',
      ),
    );
    expect(within(history).getByTestId('manager-chat-answer')).toHaveTextContent(
      'Всё готово.',
    );
  });

  it('вопрос уходит в askManager, поле очищается', async () => {
    renderModal();
    const input = await screen.findByTestId('manager-chat-input');
    fireEvent.change(input, { target: { value: 'Как дела с тестами?' } });
    fireEvent.click(screen.getByTestId('manager-chat-send'));

    await waitFor(() =>
      expect(askManager).toHaveBeenCalledWith('issue-1', 'Как дела с тестами?'),
    );
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('живой ответ виден, пока чат выполняется', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });
    renderModal({
      liveEventsByRun: {
        [ASK_RUN_ID]: [piText('Первая часть. '), piText('Вторая часть.')],
      },
    });

    const answer = await screen.findByTestId('manager-chat-answer');
    await waitFor(() => {
      expect(answer).toHaveTextContent('Первая часть.');
      expect(answer).toHaveTextContent('Вторая часть.');
    });
  });

  it('история сессии важнее живого потока для завершённого хода', async () => {
    stubHistory([piEntryText('Сохранённая сессия')]);
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ answer: 'Сохранённый ответ.' })],
      active: false,
      pending_proposal: null,
    });
    renderModal({
      liveEventsByRun: { [ASK_RUN_ID]: [piText('Живой кусок')] },
    });

    const answer = await screen.findByTestId('manager-chat-answer');
    await waitFor(() =>
      expect(answer).toHaveTextContent('Сохранённая сессия'),
    );
    expect(answer).not.toHaveTextContent('Живой кусок');
  });

  it('без событий показывается сохранённый ответ', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ answer: 'Сохранённый ответ.' })],
      active: false,
      pending_proposal: null,
    });
    renderModal();

    const answer = await screen.findByTestId('manager-chat-answer');
    await waitFor(() =>
      expect(answer).toHaveTextContent('Сохранённый ответ.'),
    );
    expect(screen.queryByTestId('session-view')).toBeNull();
  });

  it('завершённый ход рендерится как сессия через SessionView', async () => {
    stubHistory([piEntryText('Ответ сессии')]);
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat()],
      active: false,
      pending_proposal: null,
    });
    renderModal();

    const answer = await screen.findByTestId('manager-chat-answer');
    await waitFor(() =>
      expect(within(answer).getByTestId('session-view')).toBeInTheDocument(),
    );
    expect(answer).toHaveTextContent('Ответ сессии');
  });

  it('модалка открывается в полном экранном layout сессии со stats-баром', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });
    const usageEvent: PiLiveEvent = {
      type: 'message_update',
      usage: piUsage({ input: 10, output: 5, totalTokens: 15 }),
      assistantMessageEvent: { type: 'start' },
    };
    renderModal({
      liveEventsByRun: { [ASK_RUN_ID]: [usageEvent] },
    });

    const overlay = await screen.findByTestId('manager-chat-modal');
    expect(overlay.className).toContain('flex-col');
    expect(screen.getByTestId('session-stats')).toBeInTheDocument();
    expect(screen.getByTestId('manager-chat-scroll')).toBeInTheDocument();
  });

  it('propose рендерит InlineQuestion, «Да» шлёт ui-response и зовёт onIterationCreated', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });
    vi.mocked(sendManagerUiResponse).mockResolvedValue({
      ok: true,
      responded: true,
      iterationId: 'iter-9',
    });
    const { onIterationCreated } = renderModal({
      liveEventsByRun: { [ASK_RUN_ID]: [PROPOSE_EVENT] },
    });

    const propose = await screen.findByTestId('manager-chat-propose');
    expect(within(propose).getByTestId('inline-question')).toBeInTheDocument();
    fireEvent.click(within(propose).getByText('Да'));

    await waitFor(() =>
      expect(sendManagerUiResponse).toHaveBeenCalledWith('issue-1', {
        id: 'q-1',
        confirmed: true,
      }),
    );
    await waitFor(() =>
      expect(onIterationCreated).toHaveBeenCalledWith('iter-9'),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('manager-chat-propose')).toBeNull(),
    );
  });

  it('отмена propose шлёт cancelled и не создаёт итерацию', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });
    const { onIterationCreated } = renderModal({
      liveEventsByRun: { [ASK_RUN_ID]: [PROPOSE_EVENT] },
    });

    const propose = await screen.findByTestId('manager-chat-propose');
    fireEvent.click(within(propose).getByTestId('question-cancel'));

    await waitFor(() =>
      expect(sendManagerUiResponse).toHaveBeenCalledWith('issue-1', {
        id: 'q-1',
        cancelled: true,
      }),
    );
    expect(onIterationCreated).not.toHaveBeenCalled();
  });

  it('кнопка закрытия зовёт onClose', async () => {
    const { onClose } = renderModal();
    fireEvent.click(await screen.findByTestId('manager-chat-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('ввод заблокирован, пока менеджер отвечает', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [makeChat({ status: 'running', answer: null })],
      active: true,
      pending_proposal: null,
    });
    renderModal();

    const input = await screen.findByTestId('manager-chat-input');
    await waitFor(() => expect(input).toBeDisabled());
    expect(screen.getByTestId('manager-chat-send')).toBeDisabled();
  });

  it('после перезагрузки propose виден из pending_proposal без SSE', async () => {
    vi.mocked(getManagerChat).mockResolvedValue({
      chats: [],
      active: false,
      pending_proposal: {
        id: 'q-9',
        title: 'Предложить итерацию',
        message: 'Нужно доделать тесты.',
      },
    });
    renderModal();

    const propose = await screen.findByTestId('manager-chat-propose');
    expect(propose).toHaveTextContent('Нужно доделать тесты.');
    expect(
      within(propose).getByRole('button', { name: 'Да' }),
    ).toBeInTheDocument();
  });
});
