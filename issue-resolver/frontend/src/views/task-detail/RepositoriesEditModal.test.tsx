import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PipelineStep } from '@issue-resolver/shared';
import type { Issue, IssueRepository, SavedRepo } from '@issue-resolver/shared';
import RepositoriesEditModal from './RepositoriesEditModal';
import { toInput } from './format';
import RepositoryStatusPanel from './RepositoryStatusPanel';
import RepositoriesField from '../../components/issue-form/RepositoriesField';
import { buildIssuePayload } from '../../components/issue-form/payload';
import { useIssueRepositories } from '../../components/issue-form/useIssueRepositories';
import type { RepoRowData } from '../../components/RepoRow';
import { RepoPrepStatus } from '../repoPrep';

function makeRepo(overrides: Partial<IssueRepository> = {}): IssueRepository {
  return {
    id: 'repo-a',
    repository_url: 'https://git.example.com/org/app.git',
    branch_name: 'main',
    create_mr: true,
    bootstrap_enabled: true,
    dev_server: true,
    created_at: '2026-10-16T00:00:00.000Z',
    updated_at: '2026-10-16T00:00:00.000Z',
    ...overrides,
  };
}

function savedRepo(
  id: string,
  fullName: string,
  defaultBranch: string,
  writeAccess: boolean,
): SavedRepo {
  const url = `https://git.example.com/org/${fullName}.git`;
  return {
    id,
    url,
    platform: 'gitlab',
    fullName: `org/${fullName}`,
    defaultBranch,
    cloneUrl: url,
    language: null,
    description: null,
    isPrivate: null,
    connectionStatus: 'ok',
    lastValidatedAt: null,
    writeAccess,
    runInstructions: null,
    runInstructionsStatus: 'unknown',
    testCredentials: null,
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T00:00:00.000Z',
  };
}

const SAVED_REPOS = [
  savedRepo('r1', 'app', 'main', true),
  savedRepo('r2', 'lib', 'dev', false),
  savedRepo('r3', 'tools', 'trunk', true),
];

function jsonResponse(
  body: unknown,
  init: { ok?: boolean; status?: number; broken?: boolean } = {},
): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => {
      if (init.broken) throw new SyntaxError('bad json');
      return body;
    },
  } as Response;
}

function makeIssue(repositories: IssueRepository[]): Issue {
  return {
    id: 'issue-1',
    title: 'Fix login bug',
    jira_issue_url: null,
    repositories,
    pipeline_steps: ['resolve'],
    status: 'completed',
    created_at: '2026-10-16T00:00:00.000Z',
    updated_at: '2026-10-16T00:00:00.000Z',
  };
}

interface PutAnswer {
  body?: unknown;
  broken?: boolean;
}

function stubFetch(repositories: IssueRepository[], put?: PutAnswer) {
  const issue = makeIssue(repositories);
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PUT' && url.endsWith('/repositories')) {
      return Promise.resolve(
        jsonResponse(put?.body ?? issue, { broken: put?.broken ?? false }),
      );
    }
    if (url.endsWith('/branches')) {
      return Promise.resolve(jsonResponse({ branches: ['main', 'dev', 'trunk'] }));
    }
    if (url.endsWith('/tags')) {
      return Promise.resolve(jsonResponse([]));
    }
    if (url.endsWith('/repositories')) {
      return Promise.resolve(jsonResponse(SAVED_REPOS));
    }
    return Promise.resolve(jsonResponse(issue));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function putBody(
  fetchMock: ReturnType<typeof vi.fn>,
): Array<Record<string, unknown>> {
  const call = fetchMock.mock.calls.find(
    ([, init]) => init?.method === 'PUT',
  );
  expect(call).toBeTruthy();
  const [, init] = call as [string, RequestInit];
  return (JSON.parse(String(init.body)) as {
    repositories: Array<Record<string, unknown>>;
  }).repositories;
}

function renderModal(
  repositories: IssueRepository[],
  devServerPid: number | null = 4321,
) {
  const queryClient = new QueryClient();
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <RepositoriesEditModal
        issueId="issue-1"
        repositories={repositories}
        devServerPort={5173}
        devServerPid={devServerPid}
        savedRepos={SAVED_REPOS}
        savedReposLoading={false}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );
  return onClose;
}

async function openModal(
  repositories: IssueRepository[],
  put?: PutAnswer,
) {
  const fetchMock = stubFetch(repositories, put);
  const onClose = renderModal(repositories);
  await screen.findByTestId('repositories-save');
  return { fetchMock, onClose };
}

function stubConflict(
  repositories: IssueRepository[],
  code: string,
  error: string,
  branchRespond?: (call: number) => string[] | null,
) {
  const issue = makeIssue(repositories);
  let branchResponses = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PUT') {
      return Promise.resolve(
        jsonResponse({ error, code }, { ok: false, status: 409 }),
      );
    }
    if (url.endsWith('/branches')) {
      branchResponses += 1;
      const branches =
        branchResponses > repositories.length && branchRespond
          ? branchRespond(branchResponses)
          : ['main', 'dev', 'trunk'];
      if (branches === null) {
        return Promise.resolve(
          jsonResponse({ error: 'git недоступен' }, { ok: false, status: 502 }),
        );
      }
      return Promise.resolve(jsonResponse({ branches }));
    }
    if (url.endsWith('/tags')) {
      return Promise.resolve(jsonResponse([]));
    }
    if (url.endsWith('/repositories')) {
      return Promise.resolve(jsonResponse(SAVED_REPOS));
    }
    return Promise.resolve(jsonResponse(issue));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

type FetchMock = ReturnType<typeof vi.fn>;

function branchCalls(fetchMock: FetchMock): number {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).endsWith('/branches'),
  ).length;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function initialRows(): IssueRepository[] {
  return [
    makeRepo(),
    makeRepo({
      id: 'repo-b',
      repository_url: SAVED_REPOS[1].url,
      branch_name: 'dev',
      create_mr: false,
      dev_server: false,
    }),
  ];
}

describe('RepositoriesEditModal — сохранение состава репозиториев', () => {
  it('сейв шлёт id существующих строк, новую строку без id и один dev_server', async () => {
    const { fetchMock } = await openModal(initialRows());

    fireEvent.click(screen.getByTestId('add-repository-row'));
    fireEvent.change(await screen.findByTestId('repository-select-2'), {
      target: { value: 'r3' },
    });
    await waitFor(() =>
      expect(
        (screen.getByTestId('repository-branch-2') as HTMLSelectElement).value,
      ).toBe('trunk'),
    );
    fireEvent.click(screen.getByTestId('repo-dev-server-2'));
    fireEvent.click(screen.getByTestId('repositories-save'));

    const rows = putBody(fetchMock);
    expect(rows).toHaveLength(3);
    expect(rows[0].id).toBe('repo-a');
    expect(rows[1].id).toBe('repo-b');
    expect(rows[2].id).toBeUndefined();
    expect(rows[2].repo_id).toBe('r3');
    expect(rows[2].base_branch).toBe('trunk');
    expect(rows[2].dev_server).toBe(true);
    expect(rows[0].dev_server).toBe(false);
    expect(rows[1].dev_server).toBe(false);
    expect(rows[0].create_mr).toBe(true);
    expect(rows[1].create_mr).toBe(false);
    expect(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')?.[0])).toContain(
      '/issues/issue-1/repositories',
    );
  });

  it('удаление строки убирает её из тела запроса', async () => {
    const { fetchMock } = await openModal(initialRows());

    fireEvent.click(screen.getAllByRole('button', { name: 'Удалить' })[0]);
    fireEvent.click(screen.getByTestId('repositories-save'));

    const rows = putBody(fetchMock);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('repo-b');
  });

  it('радио dev-сервера: выбор новой строки снимает его со старой', async () => {
    await openModal(initialRows());

    expect(
      (screen.getByTestId('repo-dev-server-0') as HTMLInputElement).checked,
    ).toBe(true);

    fireEvent.click(screen.getByTestId('repo-dev-server-1'));

    expect(
      (screen.getByTestId('repo-dev-server-0') as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByTestId('repo-dev-server-1') as HTMLInputElement).checked,
    ).toBe(true);
  });

  it('выключенный тумблер «Dev сервер» блокирует радио и подсказывает про остановку', async () => {
    await openModal(initialRows());

    fireEvent.click(screen.getAllByRole('switch', { name: 'Dev сервер' })[0]);

    expect(screen.getByTestId('repo-dev-server-0')).toBeDisabled();
    expect(screen.getByTestId('dev-server-none')).toHaveTextContent(
      'будет остановлен, порт освободится',
    );
  });

  it('тело PUT без repositories даёт подсказку с именем поля, модалка открыта', async () => {
    const { onClose } = await openModal(initialRows(), {
      body: { id: 'issue-1', title: 'Fix login bug' },
    });

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent('repositories');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('repositories-edit-modal')).toBeTruthy();
  });

  it('неразбираемое тело PUT ведёт себя как раньше: закрытие без подсказки', async () => {
    const { onClose } = await openModal(initialRows(), { broken: true });

    fireEvent.click(screen.getByTestId('repositories-save'));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('409 с кодом busy показывает ошибку, не закрывает модалку и сохраняет правки', async () => {
    const issue = makeIssue([makeRepo()]);
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PUT') {
        return Promise.resolve(
          jsonResponse(
            {
              error: 'задача занята прогоном — дождитесь его окончания',
              code: 'busy',
            },
            { ok: false, status: 409 },
          ),
        );
      }
      if (url.endsWith('/branches')) {
        return Promise.resolve(jsonResponse({ branches: ['main'] }));
      }
      if (url.endsWith('/tags')) {
        return Promise.resolve(jsonResponse([]));
      }
      if (url.endsWith('/repositories')) {
        return Promise.resolve(jsonResponse(SAVED_REPOS));
      }
      return Promise.resolve(jsonResponse(issue));
    });
    vi.stubGlobal('fetch', fetchMock);
    const onClose = renderModal([makeRepo()]);
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repo-mr-0'));
    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent('занята');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'задача занята прогоном — дождитесь его окончания',
    );
    expect(screen.getByTestId('repositories-edit-modal')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId('repo-mr-0') as HTMLInputElement).checked,
    ).toBe(false);
    expect(screen.getByTestId('repositories-save')).toBeEnabled();
  });

  it('409 duplicate показывает свою подсказку и держит модалку открытой', async () => {
    stubConflict(
      [makeRepo()],
      'duplicate',
      'репозиторий уже в списке: https://git.example.com/org/app.git main',
    );
    const onClose = renderModal([makeRepo()]);
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Такой репозиторий уже есть в списке.',
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'репозиторий уже в списке',
    );
    expect(screen.getByTestId('repositories-edit-modal')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('repositories-save')).toBeEnabled();
  });

  it('409 multiple_dev_servers показывает свою подсказку', async () => {
    stubConflict(
      initialRows(),
      'multiple_dev_servers',
      'точка входа dev-сервера может быть только одна',
    );
    const onClose = renderModal(initialRows());
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Dev-сервер можно выбрать только для одного репозитория.',
    );
    expect(screen.getByTestId('repositories-edit-modal')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('подсказка про зарезервированный порт при dev_server_pid null', async () => {
    stubFetch([makeRepo({ dev_server: false })]);
    renderModal([makeRepo({ dev_server: false })], null);
    await screen.findByTestId('repositories-save');

    expect(screen.getByTestId('dev-server-none')).toHaveTextContent(
      'порт 5173 зарезервирован, но dev-сервер не отвечает',
    );
    expect(
      screen.queryByText('будет остановлен, порт освободится'),
    ).not.toBeInTheDocument();
  });

  it('пока список репозиториев грузится, редактора и сейва нет', async () => {
    stubFetch([makeRepo()]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RepositoriesEditModal
          issueId="issue-1"
          repositories={[makeRepo()]}
          devServerPort={5173}
          devServerPid={4321}
          savedRepos={SAVED_REPOS}
          savedReposLoading
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId('repositories-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('repositories-save')).not.toBeInTheDocument();
  });
});

const EDIT_BLOCKED_HINT = 'Задача занята итерацией';

describe('RepositoryStatusPanel — редактирование и dev-порт', () => {
  function renderPanel(blocked: boolean, devServer: boolean) {
    render(
      <RepositoryStatusPanel
        rows={[
          {
            repository: makeRepo({ dev_server: devServer }),
            fullName: 'org/app',
            status: RepoPrepStatus.ready,
            devServer,
            devServerPort: 5173,
          },
          {
            repository: makeRepo({
              id: 'repo-b',
              repository_url: 'https://git.example.com/org/lib.git',
              dev_server: false,
            }),
            fullName: 'org/lib',
            status: RepoPrepStatus.ready,
            devServer: false,
            devServerPort: undefined,
          },
        ]}
        devServerDown={null}
        mrItems={[]}
        reviewIteration={null}
        fetchingReviewId={null}
        stoppingDevServers={false}
        error={null}
        message={null}
        onEdit={() => undefined}
        editDisabled={blocked}
        editHint={blocked ? EDIT_BLOCKED_HINT : 'Изменить состав репозиториев'}
        actions={{
          onFetchReview: () => undefined,
          onStopDevServers: () => undefined,
          onCopyDevPort: () => undefined,
        }}
      />,
    );
  }

  it('в занятой задаче кнопка «Редактировать» заблокирована с подсказкой', () => {
    renderPanel(true, false);

    const button = screen.getByTestId('edit-repositories');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', EDIT_BLOCKED_HINT);
  });

  it('чип с портом только в строке dev-сервера, кнопка «стоп» одна в шапке', () => {
    renderPanel(false, true);

    const chips = screen.getAllByTestId('repo-dev-port');
    expect(chips).toHaveLength(1);
    expect(chips[0].closest('li')).toHaveAttribute('data-repo', 'org/app');
    expect(screen.getAllByTestId('panel-stop-dev')).toHaveLength(1);
  });
});

function row(
  repoId: string,
  baseBranch: string,
  devServer: boolean,
  bootstrapEnabled = true,
): RepoRowData {
  return {
    repo_id: repoId,
    base_branch: baseBranch,
    bootstrap_enabled: bootstrapEnabled,
    dev_server: devServer,
    create_mr: false,
    branches: [],
    branchesLoading: false,
  };
}

describe('Форма создания задачи — радио dev-сервера', () => {
  function hookWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={new QueryClient()}>
        {children}
      </QueryClientProvider>
    );
  }

  it('по умолчанию помечена первая bootstrap-строка, «без dev-сервера» снимает', () => {
    const { result } = renderHook(
      () =>
        useIssueRepositories(
          [
            { repo_id: 'r1', base_branch: 'main', bootstrap_enabled: false },
            { repo_id: 'r2', base_branch: 'dev' },
          ],
          { defaultDevServer: true },
        ),
      { wrapper: hookWrapper },
    );

    expect(
      result.current.repositories.map((item) => item.dev_server),
    ).toEqual([false, true]);

    act(() => result.current.clearRepositoryDevServer());
    expect(
      result.current.repositories.every((item) => item.dev_server !== true),
    ).toBe(true);

    act(() => result.current.selectRepositoryDevServer(0));
    expect(
      result.current.repositories.every((item) => item.dev_server !== true),
    ).toBe(true);

    act(() => result.current.selectRepositoryDevServer(1));
    expect(
      result.current.repositories.map((item) => item.dev_server),
    ).toEqual([false, true]);
  });

  it('payload создаёт задачи несёт dev_server только у выбранной строки', () => {
    const payload = buildIssuePayload({
      title: 'Fix login bug',
      jiraIssueUrl: '',
      repositories: [row('r1', 'main', true), row('r2', 'dev', false)],
      additionalContext: '',
      chosenSteps: new Set([PipelineStep.resolve]),
      prRepoIds: new Set<string>(),
      stepModels: {},
      stepThinkingLevels: {},
      devOpsModel: '',
      devOpsThinkingLevel: '',
      workerCount: 0,
      runImmediately: true,
    });

    const repositories = payload.repositories as unknown as Array<
      Record<string, unknown>
    >;
    expect(repositories[0].dev_server).toBe(true);
    expect(repositories[1].dev_server).toBe(false);
  });

  it('RepositoriesField рисует радио строк и кнопку снятия dev-сервера', () => {
    const onSelectDevServer = vi.fn();
    const onClearDevServer = vi.fn();

    render(
      <RepositoriesField
        repositories={[row('r1', 'main', true), row('r2', 'dev', false)]}
        savedRepos={SAVED_REPOS}
        savedReposLoading={false}
        savedReposErrorText={null}
        onSelectRepo={() => undefined}
        onUpdateBranch={() => undefined}
        onToggleBootstrap={() => undefined}
        onSelectDevServer={onSelectDevServer}
        onClearDevServer={onClearDevServer}
        onRemove={() => undefined}
        onAdd={() => undefined}
      />,
    );

    expect(screen.getByTestId('repo-dev-server-0')).toBeChecked();
    expect(screen.getByTestId('repo-dev-server-1')).not.toBeChecked();

    fireEvent.click(screen.getByTestId('repo-dev-server-1'));
    expect(onSelectDevServer).toHaveBeenCalledWith(1);

    fireEvent.click(screen.getByTestId('dev-server-clear'));
    expect(onClearDevServer).toHaveBeenCalled();
    expect(screen.getByTestId('dev-server-clear')).toHaveTextContent(
      'Отключить dev-сервер задачи',
    );
  });

  it('снятие bootstrap у выбранной строки снимает и dev-сервер', () => {
    const { result } = renderHook(
      () =>
        useIssueRepositories(
          [{ repo_id: 'r1', base_branch: 'main' }],
          { defaultDevServer: true },
        ),
      { wrapper: hookWrapper },
    );

    act(() => result.current.toggleRepositoryBootstrap(0));

    expect(result.current.repositories[0].bootstrap_enabled).toBe(false);
    expect(result.current.repositories[0].dev_server).toBe(false);
  });
});

describe('toInput — пустая ветка не уезжает в тело запроса', () => {
  function makeRow(overrides: Partial<RepoRowData> = {}): RepoRowData {
    return {
      repo_id: 'r1',
      base_branch: 'main',
      bootstrap_enabled: true,
      branches: ['main'],
      branchesLoading: false,
      ...overrides,
    };
  }

  it('пустая base_branch исключает ключ, непустая уходит дословно', () => {
    const withoutBranch = toInput(makeRow({ base_branch: '' }));

    expect('base_branch' in withoutBranch).toBe(false);
    expect(withoutBranch.repo_id).toBe('r1');

    const withBranch = toInput(makeRow({ base_branch: 'feature/x-y' }));

    expect(withBranch.base_branch).toBe('feature/x-y');
  });

  it('id существующей строки сохраняется, новая строка уходит без id', () => {
    expect(toInput(makeRow({ id: 'repo-a' })).id).toBe('repo-a');
    expect('id' in toInput(makeRow())).toBe(false);
  });
});

describe('RepositoriesEditModal — перечитка веток после 409 unknown_branch', () => {
  it('unknown_branch перечитывает ветки, меняет список и показывает подсказку', async () => {
    const rows = initialRows();
    const fetchMock = stubConflict(
      rows,
      'unknown_branch',
      'ветка feature/old не найдена в https://git.example.com/org/app.git',
      (call) =>
        call > rows.length ? ['main', 'feature/x-y'] : ['main', 'dev', 'trunk'],
    );
    renderModal(rows);
    await screen.findByTestId('repositories-save');
    await waitFor(() => expect(branchCalls(fetchMock)).toBe(rows.length));

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Такой ветки в репозитории нет — выбери другую.',
    );
    expect(await screen.findByTestId('branches-reloaded')).toHaveTextContent(
      'Перечитано 2 из 2',
    );
    expect(screen.getByTestId('branches-reloaded')).toHaveTextContent(
      'отклонённая ветка осталась в списке',
    );
    expect(branchCalls(fetchMock)).toBe(rows.length * 2);

    const branchSelect = screen.getByTestId(
      'repository-branch-0',
    ) as HTMLSelectElement;

    await waitFor(() =>
      expect(
        within(branchSelect).getByRole('option', { name: 'feature/x-y' }),
      ).toBeInTheDocument(),
    );
    expect(
      within(branchSelect).queryByRole('option', { name: 'trunk' }),
    ).toBeNull();
    expect(screen.getByTestId('repositories-edit-modal')).toBeInTheDocument();
  });

  it('другая 409 не перечитывает ветки и не даёт подсказки', async () => {
    const rows = initialRows();
    const fetchMock = stubConflict(rows, 'busy', 'задача занята прогоном');
    renderModal(rows);
    await screen.findByTestId('repositories-save');
    await waitFor(() => expect(branchCalls(fetchMock)).toBe(rows.length));

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent('занята');
    expect(screen.queryByTestId('branches-reloaded')).toBeNull();
    expect(branchCalls(fetchMock)).toBe(rows.length);
  });

  it('409 без кода не перечитывает ветки', async () => {
    const rows = initialRows();
    const fetchMock = stubConflict(rows, '', 'ветка не найдена');
    renderModal(rows);
    await screen.findByTestId('repositories-save');
    await waitFor(() => expect(branchCalls(fetchMock)).toBe(rows.length));

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'ветка не найдена',
    );
    expect(screen.queryByTestId('branches-reloaded')).toBeNull();
    expect(branchCalls(fetchMock)).toBe(rows.length);
  });

  it('повторная попытка сейва перечитывает ветки заново', async () => {
    const rows = initialRows();
    const fetchMock = stubConflict(
      rows,
      'unknown_branch',
      'ветка feature/old не найдена',
      (call) =>
        call > rows.length ? ['main', 'feature/x-y'] : ['main', 'dev', 'trunk'],
    );
    renderModal(rows);
    await screen.findByTestId('repositories-save');
    await waitFor(() => expect(branchCalls(fetchMock)).toBe(rows.length));

    fireEvent.click(screen.getByTestId('repositories-save'));
    await screen.findByTestId('branches-reloaded');
    await waitFor(() => expect(branchCalls(fetchMock)).toBe(rows.length * 2));

    fireEvent.click(screen.getByTestId('repositories-save'));
    await waitFor(() => expect(branchCalls(fetchMock)).toBe(rows.length * 3));

    expect(screen.getByTestId('branches-reloaded')).toHaveTextContent(
      'Перечитано 2 из 2',
    );
    expect(screen.getByTestId('repositories-save')).toBeEnabled();
  });

  it('при недоступном git подсказка не обещает перечитку', async () => {
    const rows = initialRows();
    stubConflict(
      rows,
      'unknown_branch',
      'ветка feature/old не найдена',
      (call) => (call > rows.length ? null : ['main', 'dev', 'trunk']),
    );
    renderModal(rows);
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByTestId('branches-reloaded')).toHaveTextContent(
      'Перечитать ветки не удалось: git недоступен.',
    );
    expect(screen.getByTestId('branches-reloaded')).not.toHaveTextContent(
      'Перечитано',
    );
  });

  it('частичная перечитка называет репозиторий, который не ответил', async () => {
    const rows = initialRows();
    stubConflict(
      rows,
      'unknown_branch',
      'ветка feature/old не найдена',
      (call) => {
        if (call <= rows.length) return ['main', 'dev', 'trunk'];
        return call % 2 === 1 ? ['main', 'feature/x-y'] : null;
      },
    );
    renderModal(rows);
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repositories-save'));

    expect(await screen.findByTestId('branches-reloaded')).toHaveTextContent(
      'Перечитано 1 из 2',
    );
    expect(screen.getByTestId('branches-reloaded')).toHaveTextContent(
      'не удалось: org/lib.',
    );
  });

  it('сейв держит «Отмену» и Escape до ответа сервера', async () => {
    const rows = initialRows();
    const issue = makeIssue(rows);
    let settlePut: ((value: Response) => void) | null = null;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PUT') {
        return new Promise<Response>((resolve) => {
          settlePut = resolve;
        });
      }
      if (url.endsWith('/branches')) {
        return Promise.resolve(jsonResponse({ branches: ['main', 'dev'] }));
      }
      if (url.endsWith('/tags')) {
        return Promise.resolve(jsonResponse([]));
      }
      if (url.endsWith('/repositories')) {
        return Promise.resolve(jsonResponse(SAVED_REPOS));
      }
      return Promise.resolve(jsonResponse(issue));
    });
    vi.stubGlobal('fetch', fetchMock);
    const onClose = renderModal(rows);
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repositories-save'));

    await waitFor(() =>
      expect(screen.getByTestId('repositories-save')).toBeDisabled(),
    );
    expect(screen.getByTestId('repositories-cancel')).toBeDisabled();
    expect(screen.getByTestId('repositories-cancel')).toHaveAttribute(
      'title',
      'Сохранение выполняется — дождитесь окончания',
    );

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.getByTestId('repositories-edit-modal')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      settlePut?.(jsonResponse(issue));
    });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(screen.getByTestId('repositories-save')).toBeEnabled();
  });

  it('ответ веток пишет только своей строке при одинаковом repo_id', async () => {
    const rows = [makeRepo(), makeRepo({ id: 'repo-a2', branch_name: 'dev' })];
    const issue = makeIssue(rows);
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/branches')) {
          call += 1;
          return Promise.resolve(
            jsonResponse({
              branches: call === 1 ? ['main', 'alpha'] : ['dev', 'beta'],
            }),
          );
        }
        if (url.endsWith('/tags')) {
          return Promise.resolve(jsonResponse([]));
        }
        if (url.endsWith('/repositories')) {
          return Promise.resolve(jsonResponse(SAVED_REPOS));
        }
        return Promise.resolve(jsonResponse(issue));
      }),
    );

    renderModal(rows);
    await screen.findByTestId('repositories-save');

    const first = screen.getByTestId('repository-branch-0') as HTMLSelectElement;
    const second = screen.getByTestId('repository-branch-1') as HTMLSelectElement;

    await waitFor(() =>
      expect(within(first).queryByRole('option', { name: 'alpha' })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(within(second).queryByRole('option', { name: 'beta' })).toBeTruthy(),
    );
    expect(within(first).queryByRole('option', { name: 'beta' })).toBeNull();
    expect(within(second).queryByRole('option', { name: 'alpha' })).toBeNull();
  });

  it('отмена доступна, когда сейв завершился ошибкой', async () => {
    const rows = initialRows();
    stubConflict(rows, 'unknown_branch', 'ветка feature/old не найдена', () => [
      'main',
    ]);
    const onClose = renderModal(rows);
    await screen.findByTestId('repositories-save');

    fireEvent.click(screen.getByTestId('repositories-save'));
    await screen.findByTestId('branches-reloaded');

    expect(screen.getByTestId('repositories-cancel')).toBeEnabled();

    fireEvent.click(screen.getByTestId('repositories-cancel'));

    expect(onClose).toHaveBeenCalled();
  });
});
