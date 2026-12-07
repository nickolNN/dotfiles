import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Issue, IssueRepository, Iteration } from '@issue-resolver/shared';
import { TaskStatus, WorkspaceProgressStatus, WorkspaceProgressStep } from '@issue-resolver/shared';
import TaskDetail from './TaskDetail';

function makeRepo(): IssueRepository {
  return {
    id: 'repo-1',
    repository_url: 'https://github.com/octocat/Hello-World',
    branch_name: 'master',
    create_mr: false,
    bootstrap_enabled: true,
    dev_server: true,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
  };
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-1',
    title: 'Fix login bug',
    jira_issue_url: null,
    repositories: [makeRepo()],
    pipeline_steps: ['resolve'],
    status: TaskStatus.preparing,
    dev_server_port: null,
    dev_server_pid: null,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    ...overrides,
  };
}

function makeIteration(): Iteration {
  return {
    id: 'iter-1',
    issue_id: 'issue-1',
    number: 1,
    context: 'first try',
    review_context: '',
    is_review_need: false,
    steps: ['resolve'],
    status: TaskStatus.running,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
  };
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

  workspaceProgress(data: {
    step: string;
    repo?: string;
    status: 'running' | 'done' | 'warning' | 'error';
    message?: string;
    devPort?: number;
  }): void {
    this.emit({
      type: 'workspace_progress',
      issueId: 'issue-1',
      data: JSON.stringify(data),
      ts: '2026-10-09T00:00:00.000Z',
    });
  }
}

function responseFor(url: string, read: () => Issue): unknown {
  if (url.endsWith('/step-runs')) return [];
  if (url.endsWith('/iterations')) return [makeIteration()];
  return read();
}

function stubFetch(read: () => Issue) {
  const fetchMock = vi.fn((input: RequestInfo | URL) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => responseFor(String(input), read),
    } as Response),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function issueFetches(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter(
    ([input]) => String(input).split('?')[0] === '/issue-resolver/api/v1/issues/issue-1',
  ).length;
}

let current: Issue;

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  current = makeIssue();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TaskDetail — плашка «Файлы задачи отсутствуют» и конец переноса', () => {
  it('уходит сама, когда перенос завершился, без перезагрузки страницы', async () => {
    current = makeIssue({ workspace_missing: true });
    const fetchMock = stubFetch(() => current);
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('workspace-missing')).toHaveTextContent(
      'Файлы задачи отсутствуют',
    );
    const before = issueFetches(fetchMock);

    current = makeIssue({ workspace_missing: false });
    act(() => {
      FakeEventSource.instances[0].workspaceProgress({
        step: WorkspaceProgressStep.ready,
        status: WorkspaceProgressStatus.done,
      });
    });

    await waitFor(() =>
      expect(screen.queryByTestId('workspace-missing')).toBeNull(),
    );
    expect(issueFetches(fetchMock)).toBeGreaterThan(before);
  });

  it('имя плашки — видимая подпись, а диагноз — отдельное описание', async () => {
    current = makeIssue({ workspace_missing: true });
    stubFetch(() => current);
    render(<TaskDetail issueId="issue-1" />);

    const badge = await screen.findByTestId('workspace-missing');
    expect(badge).toHaveAccessibleName('Файлы задачи отсутствуют');

    const description = screen.getByTestId('workspace-missing-description');
    expect(badge.getAttribute('aria-describedby')).toBe(description.id);
    expect(badge).not.toContain(description);
    expect(description).not.toHaveAttribute('hidden');
    expect(badge).toHaveAccessibleDescription(
      'Чекаут репозитория отсутствует или неполон: папка удалена, клон не выполнялся или был прерван, либо на диске только частичный (shallow/blobless) клон — для репозитория, который нужно собирать или пушить, полный перенос ещё предстоит',
    );
  });

  it('в подсказке названы все причины, включая неполный клон', async () => {
    current = makeIssue({ workspace_missing: true });
    stubFetch(() => current);
    render(<TaskDetail issueId="issue-1" />);

    const badge = await screen.findByTestId('workspace-missing');
    expect(badge).toHaveTextContent('Файлы задачи отсутствуют');

    const causes = [
      'папка удалена',
      'клон не выполнялся или был прерван',
      'частичный (shallow/blobless) клон',
      'полный перенос ещё предстоит',
    ];
    const hint = badge.getAttribute('title') ?? '';
    for (const cause of causes) {
      expect(hint).toContain(cause);
    }

    const description = screen.getByTestId('workspace-missing-description');
    expect(description.textContent).toBe(hint);
    for (const cause of causes) {
      expect(description.textContent).toContain(cause);
    }
  });

  it('появляется сама, когда перенос упал и папки правда нет', async () => {
    current = makeIssue({ workspace_missing: false });
    const fetchMock = stubFetch(() => current);
    render(<TaskDetail issueId="issue-1" />);

    await screen.findByText('Fix login bug');
    expect(screen.queryByTestId('workspace-missing')).toBeNull();
    const before = issueFetches(fetchMock);

    current = makeIssue({ workspace_missing: true });
    act(() => {
      FakeEventSource.instances[0].workspaceProgress({
        step: WorkspaceProgressStep.cloning,
        repo: 'Hello-World',
        status: WorkspaceProgressStatus.error,
        message: 'git clone timed out',
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId('workspace-missing')).toBeInTheDocument(),
    );
    expect(issueFetches(fetchMock)).toBeGreaterThan(before);
  });

  it('шаг клонирования не порождает запрос задачи — плашка не поллит', async () => {
    current = makeIssue({ workspace_missing: true });
    const fetchMock = stubFetch(() => current);
    render(<TaskDetail issueId="issue-1" />);

    await screen.findByTestId('workspace-missing');
    const before = issueFetches(fetchMock);

    act(() => {
      FakeEventSource.instances[0].workspaceProgress({
        step: WorkspaceProgressStep.cloning,
        repo: 'Hello-World',
        status: WorkspaceProgressStatus.running,
      });
    });
    await waitFor(() => expect(screen.getByTestId('workspace-missing')).toBeInTheDocument());

    expect(issueFetches(fetchMock)).toBe(before);
  });
});
