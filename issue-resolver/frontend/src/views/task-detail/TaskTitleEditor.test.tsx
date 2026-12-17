import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TaskTitleEditor from './TaskTitleEditor';
import { queryKeys } from '../../lib/query-keys';

function jsonResponse(
  body: unknown,
  init: { ok?: boolean; status?: number } = {},
): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as Response;
}

function renderEditor() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
  render(
    <QueryClientProvider client={queryClient}>
      <TaskTitleEditor issueId="issue-1" title="Fix login bug" />
    </QueryClientProvider>,
  );
  return { invalidateQueries };
}

function openEditor() {
  fireEvent.click(screen.getByRole('button', { name: 'Переименовать задачу' }));
  return screen.getByLabelText('Название задачи');
}

function putCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === 'PUT',
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TaskTitleEditor', () => {
  it('карандаш виден рядом с заголовком задачи', () => {
    vi.stubGlobal('fetch', vi.fn());
    renderEditor();
    expect(
      screen.getByRole('heading', { name: 'Fix login bug' }),
    ).toBeInTheDocument();
    const pencil = screen.getByRole('button', {
      name: 'Переименовать задачу',
    });
    expect(pencil).toBeInTheDocument();
    expect(pencil).toHaveAttribute('title', 'Переименовать задачу');
  });

  it('клик по карандашу открывает поле с текущим названием', () => {
    vi.stubGlobal('fetch', vi.fn());
    renderEditor();
    const input = openEditor();
    expect(input).toHaveValue('Fix login bug');
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('Enter отправляет обрезанное название и инвалидирует оба ключа', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ id: 'issue-1', title: 'Новое название' })),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { invalidateQueries } = renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: '  Новое название  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    const [url, init] = putCalls(fetchMock)[0] as [string, RequestInit];
    expect(url).toBe('/issue-resolver/api/v1/issues/issue-1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ title: 'Новое название' });

    await waitFor(() =>
      expect(screen.queryByLabelText('Название задачи')).toBeNull(),
    );
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.issue('issue-1'),
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.issues,
    });
  });

  it('Esc отменяет переименование без запроса', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Черновик' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText('Название задачи')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Fix login bug' }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blur отменяет переименование без запроса', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Черновик' } });
    fireEvent.blur(input);
    expect(screen.queryByLabelText('Название задачи')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Fix login bug' }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('кнопка ✓ сохраняет обрезанное название', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ id: 'issue-1', title: 'Новое название' })),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: ' Новое название ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить название' }));
    await waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    const [, init] = putCalls(fetchMock)[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ title: 'Новое название' });
    await waitFor(() =>
      expect(screen.queryByLabelText('Название задачи')).toBeNull(),
    );
  });

  it('кнопка ✗ отменяет переименование без запроса', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Черновик' } });
    fireEvent.click(
      screen.getByRole('button', { name: 'Отменить переименование' }),
    );
    expect(screen.queryByLabelText('Название задачи')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Fix login bug' }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ошибка сервера оставляет редактор открытым с текстом и сообщением', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ error: 'Название занято' }, { ok: false, status: 409 }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Моё название' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Название занято');
    expect(screen.getByLabelText('Название задачи')).toHaveValue('Моё название');
  });

  it('сетевая ошибка оставляет редактор открытым с текстом и сообщением', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('Failed to fetch')));
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Моё название' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch');
    expect(screen.getByLabelText('Название задачи')).toHaveValue('Моё название');
  });

  it('пустое название после trim показывает подсказку и не шлёт запрос', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Название не может быть пустым',
    );
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Название задачи')).toBeInTheDocument();
  });

  it('название длиннее 200 символов показывает подсказку и не шлёт запрос', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'я'.repeat(201) } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Название не должно превышать 200 символов',
    );
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Название задачи')).toBeInTheDocument();
  });

  it('Tab из поля оставляет редактор открытым и фокусирует кнопку ✓', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    const saveButton = screen.getByRole('button', {
      name: 'Сохранить название',
    });
    fireEvent.blur(input, { relatedTarget: saveButton });
    saveButton.focus();
    expect(screen.getByLabelText('Название задачи')).toBeInTheDocument();
    expect(document.activeElement).toBe(saveButton);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('активация сфокусированной кнопки ✓ сохраняет название', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ id: 'issue-1', title: 'Новое название' })),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: ' Новое название ' } });
    const saveButton = screen.getByRole('button', {
      name: 'Сохранить название',
    });
    fireEvent.blur(input, { relatedTarget: saveButton });
    saveButton.focus();
    fireEvent.click(saveButton);
    await waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    const [, init] = putCalls(fetchMock)[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ title: 'Новое название' });
    await waitFor(() =>
      expect(screen.queryByLabelText('Название задачи')).toBeNull(),
    );
  });

  it('blur на элемент вне редактора отменяет переименование', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Черновик' } });
    fireEvent.blur(input, { relatedTarget: outside });
    expect(screen.queryByLabelText('Название задачи')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Fix login bug' }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    outside.remove();
  });

  it('поле и кнопки заблокированы, пока запрос выполняется; blur не отменяет', async () => {
    let resolveFetch: (value: Response) => void = () => {};
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderEditor();
    const input = openEditor();
    fireEvent.change(input, { target: { value: 'Новое название' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByLabelText('Название задачи')).toBeDisabled(),
    );
    expect(
      screen.getByRole('button', { name: 'Сохранить название' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Отменить переименование' }),
    ).toBeDisabled();
    fireEvent.blur(screen.getByLabelText('Название задачи'));
    expect(screen.getByLabelText('Название задачи')).toBeInTheDocument();
    resolveFetch(jsonResponse({ id: 'issue-1', title: 'Новое название' }));
    await waitFor(() =>
      expect(screen.queryByLabelText('Название задачи')).toBeNull(),
    );
  });
});