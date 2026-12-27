import { afterEach, describe, expect, it, vi } from 'vitest';
import { getManagerChat } from './manager-chat';

function stubBody(body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      ({
        ok: true,
        status: 200,
        json: async () => body,
      }) as Response,
    ),
  );
}

const CHAT = {
  id: 'chat-1',
  question: 'Что сделано?',
  answer: null,
  status: 'running',
  ask_run_id: 'issue.issue-1.manager-ask',
  model: null,
  created_at: '2026-12-17T15:00:00.000Z',
  updated_at: '2026-12-17T15:00:00.000Z',
};

const PROPOSAL = {
  id: 'q-1',
  title: 'Предложить итерацию',
  message: 'Нужно доделать тесты.',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getManagerChat — защита полей ответа', () => {
  it('валидное тело читается целиком', async () => {
    stubBody({ chats: [CHAT], active: true, pending_proposal: PROPOSAL });

    const result = await getManagerChat('issue-1');

    expect(result).toEqual({
      chats: [{ ...CHAT, sessionId: null }],
      active: true,
      pending_proposal: PROPOSAL,
    });
  });

  it('sessionId сохраняется, отсутствующий нормализуется в null', async () => {
    stubBody({
      chats: [
        { ...CHAT, sessionId: 'issue.issue-1.manager-ask' },
        { ...CHAT, id: 'chat-2' },
      ],
      active: false,
    });

    const result = await getManagerChat('issue-1');

    expect(result.chats[0].sessionId).toBe('issue.issue-1.manager-ask');
    expect(result.chats[1].sessionId).toBeNull();
  });

  it('pending_proposal отсутствует → null', async () => {
    stubBody({ chats: [], active: false });

    await expect(getManagerChat('issue-1')).resolves.toEqual({
      chats: [],
      active: false,
      pending_proposal: null,
    });
  });

  it('pending_proposal null → null', async () => {
    stubBody({ chats: [], active: false, pending_proposal: null });

    await expect(getManagerChat('issue-1')).resolves.toMatchObject({
      pending_proposal: null,
    });
  });

  it.each([
    ['тело не объект', 'garbage'],
    ['тело массив', []],
    ['chats не массив', { chats: 'x', active: false }],
    ['чат без id', { chats: [{ ...CHAT, id: 1 }], active: false }],
    [
      'чат с неизвестным статусом',
      { chats: [{ ...CHAT, status: 'idle' }], active: false },
    ],
    [
      'чат с sessionId не строкой',
      { chats: [{ ...CHAT, sessionId: 42 }], active: false },
    ],
    ['active не boolean', { chats: [], active: 'yes' }],
    [
      'pending_proposal строка',
      { chats: [], active: false, pending_proposal: 'q-1' },
    ],
    [
      'pending_proposal без message',
      { chats: [], active: false, pending_proposal: { id: 'q-1', title: 't' } },
    ],
  ])('malformed: %s → ошибка', async (_label, body) => {
    stubBody(body);

    await expect(getManagerChat('issue-1')).rejects.toThrow(
      'Некорректный ответ чата менеджера',
    );
  });

  it('malformed chats называет поле', async () => {
    stubBody({ chats: 'x', active: false });

    await expect(getManagerChat('issue-1')).rejects.toThrow('поле «chats»');
  });

  it('malformed pending_proposal называет поле', async () => {
    stubBody({ chats: [], active: false, pending_proposal: { id: 'q-1' } });

    await expect(getManagerChat('issue-1')).rejects.toThrow(
      'поле «pending_proposal»',
    );
  });
});