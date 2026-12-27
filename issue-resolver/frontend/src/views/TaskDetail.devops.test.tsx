import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { Issue, Iteration, StepRunWithLog } from '@issue-resolver/shared';
import TaskDetail from './TaskDetail';
import { ndjsonResponse, piEntryText, piText, stepEventEnvelope } from '../test/pi-fixtures';
import { POLL_INTERVAL_MS } from './task-detail/useStatusPoll';
import { TaskStatus, StepRunStatus, SyntheticDevopsContext } from '@issue-resolver/shared';

const DEVOPS_SESSION = 'issue.issue-1.devops';

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-1',
    title: 'Fix login bug',
    jira_issue_url: null,
    repositories: [
      {
        id: 'repo-1',
        repository_url: 'https://example.com/acme/app.git',
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: true,
        created_at: '2026-10-09T00:00:00.000Z',
        updated_at: '2026-10-09T00:00:00.000Z',
      },
    ],
    pipeline_steps: ['resolve'],
    status: TaskStatus.completed,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    ...overrides,
  };
}

function makeIteration(overrides: Partial<Iteration> = {}): Iteration {
  return {
    id: 'iter-1',
    issue_id: 'issue-1',
    number: 1,
    context: 'first try',
    review_context: '',
    is_review_need: false,
    steps: ['resolve'],
    status: TaskStatus.completed,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function notFoundResponse(): Response {
  return {
    ok: false,
    status: 404,
    json: async () => ({ error: 'devops run not found' }),
  } as Response;
}

function makeRunLog(overrides: Partial<StepRunWithLog> = {}): StepRunWithLog {
  return {
    id: 'run-1',
    issue_id: 'issue-1',
    iteration_id: null,
    step: 'devops',
    attempt: 2,
    context: 'manual',
    status: StepRunStatus.success,
    feedback: null,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:01:00.000Z',
    stdout: 'npm ci\ndone',
    stderr: '',
    sessionId: null,
    stats: null,
    report: JSON.stringify({ status: 'pass', summary: 'DevOps: 1/1' }),
    screenshotsDir: null,
    ...overrides,
  } as StepRunWithLog;
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

function stubFetch(
  options: {
    devopsStatus?: () => Response;
    devopsRun?: () => Response;
    onDevopsPost?: () => Response;
    issue?: Issue;
    sessionEntries?: unknown[];
  } = {},
) {
  const issue = options.issue ?? makeIssue();
  const iteration = makeIteration();

  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/session')) {
      return Promise.resolve(ndjsonResponse(options.sessionEntries ?? []));
    }
    if (url.endsWith('/devops/status')) {
      return Promise.resolve(
        options.devopsStatus
          ? options.devopsStatus()
          : jsonResponse({ status: 'idle' }),
      );
    }
    if (url.endsWith('/devops/run')) {
      return Promise.resolve(
        options.devopsRun ? options.devopsRun() : notFoundResponse(),
      );
    }
    if (url.endsWith('/devops') && init?.method === 'POST') {
      return Promise.resolve(
        options.onDevopsPost
          ? options.onDevopsPost()
          : jsonResponse({ ok: true, devopsRunId: DEVOPS_SESSION }),
      );
    }
    if (url.endsWith('/report/status')) {
      return Promise.resolve(jsonResponse({ status: 'idle' }));
    }
    if (url.endsWith('/report/run')) {
      return Promise.resolve(notFoundResponse());
    }
    if (url.endsWith('/control') && init?.method === 'POST') {
      return Promise.resolve(jsonResponse({ ok: true, data: {} }));
    }
    if (url.endsWith('/control')) {
      return Promise.resolve(jsonResponse({ error: 'no session' }));
    }
    if (url.endsWith('/step-runs')) {
      return Promise.resolve(jsonResponse([]));
    }
    if (url.endsWith('/result') && init?.method === 'HEAD') {
      return Promise.resolve({
        ok: false,
        status: 404,
        headers: { get: () => null },
      } as unknown as Response);
    }
    if (url.endsWith('/iterations')) {
      return Promise.resolve(jsonResponse([iteration]));
    }
    return Promise.resolve(jsonResponse(issue));
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function emitDevopsLog(data: string): void {
  act(() => {
    FakeEventSource.instances[0]?.emit(
      stepEventEnvelope(DEVOPS_SESSION, piText(data)),
    );
  });
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TaskDetail — DevOps задачи', () => {
  it('секция одна на задачу, а не на репозиторий', async () => {
    stubFetch({
      issue: makeIssue({
        repositories: [
          ...makeIssue().repositories,
          {
            ...makeIssue().repositories[0],
            id: 'repo-2',
            repository_url: 'https://example.com/acme/web.git',
            dev_server: false,
          },
        ],
      }),
    });
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    expect(await screen.findAllByTestId('repo-status-row')).toHaveLength(2);
    expect(screen.getAllByTestId('devops-section')).toHaveLength(1);
    expect(screen.getAllByTestId('devops-restart')).toHaveLength(1);
  });

  it('нет прогонов → idle и кнопка перезапуска активна', async () => {
    stubFetch();
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const section = await screen.findByTestId('devops-section');
    expect(section).toHaveTextContent('DevOps');
    expect(screen.getByTestId('devops-idle')).toBeInTheDocument();
    expect(screen.getByTestId('devops-restart')).toBeEnabled();
    expect(screen.queryByTestId('devops-expand')).toBeNull();
  });

  it('клик по перезапуску шлёт POST /devops', async () => {
    const fetchMock = stubFetch();
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    fireEvent.click(await screen.findByTestId('devops-restart'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/issues/issue-1/devops'),
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('прогон идёт → статус running, кнопка заблокирована', async () => {
    stubFetch({
      devopsStatus: () =>
        jsonResponse({
          status: 'running',
          startedAt: '2026-10-09T00:00:00.000Z',
        }),
    });
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('devops-running')).toBeInTheDocument();
    expect(screen.getByTestId('devops-restart')).toBeDisabled();
  });

  it('живые SSE-события прогона показываются в секции', async () => {
    stubFetch({
      devopsStatus: () =>
        jsonResponse({
          status: 'running',
          startedAt: '2026-10-09T00:00:00.000Z',
        }),
    });
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByTestId('devops-running');

    emitDevopsLog('npm ci\n');

    await waitFor(() =>
      expect(screen.getByTestId('devops-live')).toHaveTextContent('npm ci'),
    );
  });

  it('успех → кнопка «Вывод» открывает сохранённую сессию', async () => {
    stubFetch({
      devopsStatus: () => jsonResponse({ status: 'success', runId: 'run-1' }),
      devopsRun: () => jsonResponse(makeRunLog()),
      sessionEntries: [piEntryText('собрано')],
    });
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('devops-success')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('devops-expand'));

    expect(await screen.findByTestId('modal-session')).toHaveTextContent(
      'собрано',
    );
  });

  it('без событий сессии модалка показывает сохранённый stdout', async () => {
    stubFetch({
      devopsStatus: () => jsonResponse({ status: 'success', runId: 'run-1' }),
      devopsRun: () => jsonResponse(makeRunLog({ sessionId: null })),
    });
    render(<TaskDetail issueId="issue-1" />);

    fireEvent.click(await screen.findByTestId('devops-expand'));
    expect(await screen.findByTestId('modal-stdout')).toHaveTextContent(
      'npm ci',
    );
  });

  it('попытка прогона показывается в заголовке модалки', async () => {
    stubFetch({
      devopsStatus: () => jsonResponse({ status: 'success', runId: 'run-1' }),
      devopsRun: () => jsonResponse(makeRunLog({ attempt: 3 })),
    });
    render(<TaskDetail issueId="issue-1" />);

    fireEvent.click(await screen.findByTestId('devops-expand'));
    expect(await screen.findByTestId('step-log-modal')).toHaveTextContent(
      'попытка 3',
    );
  });

  it('ошибка прогона → причина из feedback', async () => {
    stubFetch({
      devopsStatus: () =>
        jsonResponse({
          status: 'failed',
          feedback: 'app: нет package.json',
        }),
    });
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('devops-failed')).toHaveTextContent(
      'нет package.json',
    );
  });

  it('сервер не отвечает на POST → текст ошибки, кнопка снова доступна', async () => {
    stubFetch({
      onDevopsPost: () =>
        ({
          ok: false,
          status: 500,
          json: async () => ({ error: 'devops factory not configured' }),
        }) as Response,
    });
    render(<TaskDetail issueId="issue-1" />);

    fireEvent.click(await screen.findByTestId('devops-restart'));

    expect(await screen.findByTestId('devops-error')).toHaveTextContent(
      'devops factory not configured',
    );
    await waitFor(() => expect(screen.getByTestId('devops-restart')).toBeEnabled());
  });

  it('сохранённый лог подтягивается при открытии задачи без перезапуска', async () => {
    stubFetch({
      devopsStatus: () => jsonResponse({ status: 'success', runId: 'run-1' }),
      devopsRun: () => jsonResponse(makeRunLog()),
    });
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('devops-expand')).toBeInTheDocument();
  });

  it('только синтетический маркер: причина показана, лога по-прежнему нет', async () => {
    const fetchMock = stubFetch({
      devopsStatus: () =>
        jsonResponse({
          status: 'idle',
          notice: {
            context: SyntheticDevopsContext.dev_server_restart,
            feedback: 'Нет свободных dev-портов в окне процесса 5175–5199',
            at: '2026-12-04T07:04:31.000Z',
            status: 'failed',
          },
        }),
      devopsRun: () => notFoundResponse(),
    });
    render(<TaskDetail issueId="issue-1" />);

    const notice = await screen.findByTestId('devops-notice');
    expect(notice.textContent).toMatch(
      /Не удалось перезапустить dev-сервер: Нет свободных dev-портов в окне процесса 5175–5199/,
    );
    expect(screen.getByTestId('devops-idle')).toBeInTheDocument();
    expect(screen.queryByTestId('devops-failed')).toBeNull();
    expect(screen.queryByTestId('devops-expand')).toBeNull();

    const runRequests = fetchMock.mock.calls.filter(([input]) =>
      String(input).endsWith('/devops/run'),
    );
    expect(runRequests).toHaveLength(0);
  });

  it('отложенный DevOps: пропуск, не отказ, и не «собирает»', async () => {
    stubFetch({
      devopsStatus: () =>
        jsonResponse({
          status: 'idle',
          notice: {
            context: SyntheticDevopsContext.repos_edited,
            feedback: 'DevOps отложен: идёт ручной прогон',
            at: '2026-12-04T07:04:31.000Z',
            status: 'skipped',
          },
        }),
      devopsRun: () => notFoundResponse(),
    });
    render(<TaskDetail issueId="issue-1" />);

    const notice = await screen.findByTestId('devops-notice');
    expect(notice.textContent).toMatch(/⏭️ DevOps пропущен: DevOps отложен/);
    expect(notice.textContent).not.toContain('Не удалось применить');
    expect(screen.getByTestId('devops-idle')).toBeInTheDocument();
    expect(screen.queryByTestId('devops-running')).toBeNull();
    expect(screen.getByTestId('devops-restart')).toBeEnabled();
    expect(screen.queryByTestId('devops-expand')).toBeNull();
  });

  it('маркер с незнакомым статусом не ломает панель', async () => {
    stubFetch({
      devopsStatus: () =>
        jsonResponse({
          status: 'idle',
          notice: {
            context: SyntheticDevopsContext.repos_edited,
            feedback: 'DevOps отложен: идёт ручной прогон',
            at: '2026-12-04T07:04:31.000Z',
            status: 'deferred_by_manual_run',
          },
        }),
      devopsRun: () => notFoundResponse(),
    });
    render(<TaskDetail issueId="issue-1" />);

    const notice = await screen.findByTestId('devops-notice');
    expect(notice.textContent).toContain(
      'Не удалось применить правку репозиториев: DevOps отложен',
    );
    expect(notice.textContent).not.toMatch(/⏭/);
    expect(screen.getByTestId('devops-restart')).toBeEnabled();
  });
});

function devopsRunRequests(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).endsWith('/devops/run'),
  ).length;
}

describe('TaskDetail — подтяжка завершённого DevOps-прогона', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('один терминальный прогон подтягивается один раз за несколько поллингов', async () => {
    const status = {
      status: 'success',
      runId: 'run-1',
      updatedAt: '2026-10-09T00:01:00.000Z',
    };
    const fetchMock = stubFetch({
      devopsStatus: () => jsonResponse(status),
      devopsRun: () => jsonResponse(makeRunLog()),
    });
    vi.useFakeTimers();
    render(<TaskDetail issueId="issue-1" />);

    for (let poll = 0; poll < 5; poll += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      });
    }

    expect(devopsRunRequests(fetchMock)).toBe(1);
    expect(screen.getByTestId('devops-expand')).toBeInTheDocument();
  });

  it('изменение updatedAt подтягивает лог заново', async () => {
    let status = {
      status: 'success',
      runId: 'run-1',
      updatedAt: '2026-10-09T00:01:00.000Z',
    };
    const fetchMock = stubFetch({
      devopsStatus: () => jsonResponse(status),
      devopsRun: () => jsonResponse(makeRunLog()),
    });
    vi.useFakeTimers();
    render(<TaskDetail issueId="issue-1" />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(devopsRunRequests(fetchMock)).toBe(1);

    status = { ...status, updatedAt: '2026-10-09T00:02:00.000Z' };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(devopsRunRequests(fetchMock)).toBe(2);
  });

  it('смена runId подтягивает лог заново, даже если updatedAt совпадает', async () => {
    let status = {
      status: 'success',
      runId: 'run-1',
      updatedAt: '2026-10-09T00:01:00.000Z',
    };
    const fetchMock = stubFetch({
      devopsStatus: () => jsonResponse(status),
      devopsRun: () => jsonResponse(makeRunLog()),
    });
    vi.useFakeTimers();
    render(<TaskDetail issueId="issue-1" />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(devopsRunRequests(fetchMock)).toBe(1);

    status = { ...status, runId: 'run-2' };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(devopsRunRequests(fetchMock)).toBe(2);
  });
});
