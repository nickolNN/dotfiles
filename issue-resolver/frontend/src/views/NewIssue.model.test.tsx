import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { Issue, ModelDescriptor, SavedRepo } from '@issue-resolver/shared';
import NewIssue from './NewIssue';
import { TaskStatus, RepoConnectionStatus, RunInstructionsStatus } from '@issue-resolver/shared';

const createdIssue: Issue = {
  id: 'issue-1',
  title: 'Fix login bug',
  jira_issue_url: null,
  repositories: [],
  pipeline_steps: ['resolve'],
  status: TaskStatus.pending,
  created_at: '2026-10-09T00:00:00.000Z',
  updated_at: '2026-10-09T00:00:00.000Z',
};

const models: ModelDescriptor[] = [
  { id: 'm1', provider: 'p1', name: 'Model One', thinkingLevels: ['off', 'high'] },
  { id: 'm2', provider: 'p1' },
];

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as Response;
}

const SAVED_REPO: SavedRepo = {
  id: 'repo-1',
  url: 'https://github.com/acme/app.git',
  platform: 'github',
  fullName: 'acme/app',
  defaultBranch: 'main',
  cloneUrl: 'https://github.com/acme/app.git',
  language: 'TypeScript',
  description: null,
  isPrivate: false,
  connectionStatus: RepoConnectionStatus.ok,
  lastValidatedAt: '2026-10-12T00:00:00.000Z',
  writeAccess: true,
  runInstructions: null,
  runInstructionsStatus: RunInstructionsStatus.unknown,
  testCredentials: null,
  createdAt: '2026-10-12T00:00:00.000Z',
  updatedAt: '2026-10-12T00:00:00.000Z',
};

function stubFetch(
  preset: Record<string, string> = {},
  thinkingPreset: Record<string, string> = {},
) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/settings/step-models')) {
      return Promise.resolve(
        jsonResponse({
          step_models: preset,
          step_thinking_levels: thinkingPreset,
        }),
      );
    }
    if (url.endsWith('/models')) {
      return Promise.resolve(jsonResponse(models));
    }
    if (url.endsWith('/repositories')) {
      return Promise.resolve(jsonResponse([SAVED_REPO]));
    }
    if (/\/repositories\/[^/]+\/branches$/.test(url)) {
      return Promise.resolve(jsonResponse({ branches: ['main', 'develop'] }));
    }
    if (init?.method === 'POST') {
      return Promise.resolve(jsonResponse(createdIssue, { status: 201 }));
    }
    return Promise.resolve(jsonResponse(createdIssue));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function fillRequired() {
  fireEvent.click(
    screen.getByRole('button', { name: 'Добавить репозиторий' }),
  );
  await waitFor(() => {
    const select = screen.getByLabelText('Репозиторий') as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.options.length).toBeGreaterThan(1);
  });
  fireEvent.change(screen.getByLabelText('Репозиторий'), {
    target: { value: 'repo-1' },
  });
  await waitFor(() =>
    expect(
      (screen.getByLabelText('Базовая ветка') as HTMLSelectElement).disabled,
    ).toBe(false),
  );
  fireEvent.change(screen.getByLabelText('Заголовок'), {
    target: { value: 'Fix login bug' },
  });
}

function postBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const postCall = fetchMock.mock.calls.find(
    ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
  );
  expect(postCall).toBeTruthy();
  const [, init] = postCall as [string, RequestInit];
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('NewIssue — селектор модели (per-step)', () => {
  it('грузит модели и рендерит селектор только для выбранных шагов (name ?? id)', async () => {
    stubFetch();

    render(<NewIssue />);

    expect(await screen.findAllByRole('option', { name: 'Model One' })).toHaveLength(2);
    expect(screen.getAllByRole('option', { name: 'm2' })).toHaveLength(2);
    expect(screen.getAllByRole('option', { name: 'По умолчанию' })).toHaveLength(4);
    expect(screen.getByLabelText('Модель для шага Исполнение')).toBeInTheDocument();
    expect(
      screen.getByLabelText('Уровень размышления для шага Исполнение'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('manager-model-input')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Планирование'));
    fireEvent.click(screen.getByLabelText('Код-ревью'));
    expect(await screen.findAllByRole('option', { name: 'Model One' })).toHaveLength(4);
  });

  it('выбор модели для resolve попадает в POST body.step_models.resolve', async () => {
    const fetchMock = stubFetch();

    render(<NewIssue />);
    await screen.findAllByRole('option', { name: 'Model One' });

    fireEvent.change(screen.getByLabelText('Модель для шага Исполнение'), {
      target: { value: 'p1/m1' },
    });
    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ resolve: 'p1/m1' });
      expect(body.model).toBeUndefined();
    });
  });

  it('выбор модели для менеджера попадает в POST body.step_models.manager', async () => {
    const fetchMock = stubFetch();

    render(<NewIssue />);
    await screen.findAllByRole('option', { name: 'Model One' });

    fireEvent.change(screen.getByTestId('manager-model-input'), {
      target: { value: 'p1/m2' },
    });
    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ manager: 'p1/m2' });
    });
  });

  it('без выбора моделей в POST body нет ни step_models, ни model', async () => {
    const fetchMock = stubFetch();

    render(<NewIssue />);
    await screen.findAllByRole('option', { name: 'Model One' });

    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toBeUndefined();
      expect(body.model).toBeUndefined();
    });
  });

  it('селектор шага рендерится только при отмеченном шаге; снятый шаг не уходит в step_models', async () => {
    const fetchMock = stubFetch();

    render(<NewIssue />);
    await screen.findAllByRole('option', { name: 'Model One' });

    expect(screen.getByLabelText('Модель для шага Исполнение')).toBeEnabled();
    expect(screen.queryByLabelText('Модель для шага Планирование')).toBeNull();

    fireEvent.click(screen.getByLabelText('Планирование'));
    const refineModel = screen.getByLabelText('Модель для шага Планирование');
    expect(refineModel).toBeEnabled();
    fireEvent.change(refineModel, { target: { value: 'p1/m2' } });

    fireEvent.click(screen.getByLabelText('Планирование'));
    expect(screen.queryByLabelText('Модель для шага Планирование')).toBeNull();

    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toBeUndefined();
    });
  });
});

describe('NewIssue — предзаполнение из сохранённого пресета', () => {
  it('пресет из настроек подставляется в селекты и уходит в POST', async () => {
    const fetchMock = stubFetch({ resolve: 'p1/m1', manager: 'p1/m2' });

    render(<NewIssue />);
    await screen.findAllByRole('option', { name: 'Model One' });

    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m1');
    });
    expect(screen.getByTestId('manager-model-input')).toHaveValue('p1/m2');

    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ resolve: 'p1/m1', manager: 'p1/m2' });
    });
  });

  it('дефолт devops из настроек предзаполняет форму и уходит в POST', async () => {
    const fetchMock = stubFetch({ devops: 'p1/m1' }, { devops: 'high' });

    render(<NewIssue />);
    await screen.findAllByRole('option', { name: 'Model One' });
    await fillRequired();

    await waitFor(() => {
      expect(screen.getByTestId('devops-model-input')).toHaveValue('p1/m1');
    });
    expect(screen.getByTestId('devops-thinking-input')).toHaveValue('high');

    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.devops_model).toBe('p1/m1');
      expect(body.devops_thinking_level).toBe('high');
    });
  });

  it('правка пользователя перебивает пресет', async () => {
    const fetchMock = stubFetch({ resolve: 'p1/m1', manager: 'p1/m2' });

    render(<NewIssue />);
    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m1');
    });

    fireEvent.change(screen.getByLabelText('Модель для шага Исполнение'), {
      target: { value: 'p1/m2' },
    });
    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ resolve: 'p1/m2', manager: 'p1/m2' });
    });
  });

  it('thinking из пресета подставляется в селект и уходит в POST', async () => {
    const fetchMock = stubFetch({ resolve: 'p1/m1' }, { resolve: 'high' });

    render(<NewIssue />);
    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m1');
    });
    expect(
      screen.getByLabelText('Уровень размышления для шага Исполнение'),
    ).toHaveValue('high');

    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ resolve: 'p1/m1' });
      expect(body.step_thinking_levels).toEqual({ resolve: 'high' });
    });
  });

  it('правка thinking пользователем перебивает пресет', async () => {
    const fetchMock = stubFetch({ resolve: 'p1/m1' }, { resolve: 'high' });

    render(<NewIssue />);
    await waitFor(() => {
      expect(
        screen.getByLabelText('Уровень размышления для шага Исполнение'),
      ).toHaveValue('high');
    });

    fireEvent.change(
      screen.getByLabelText('Уровень размышления для шага Исполнение'),
      { target: { value: 'off' } },
    );
    await fillRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }));

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_thinking_levels).toEqual({ resolve: 'off' });
    });
  });
});