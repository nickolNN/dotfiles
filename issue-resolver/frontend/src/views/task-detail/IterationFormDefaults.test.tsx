import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { Issue, Iteration, ModelDescriptor } from '@issue-resolver/shared';
import { TaskStatus } from '@issue-resolver/shared';
import TaskDetail from '../TaskDetail';
import { setMarkdownEditorValue } from '../../test/markdown-editor';

const models: ModelDescriptor[] = [
  { id: 'm1', provider: 'p1', name: 'Model One', thinkingLevels: ['off', 'high'] },
  { id: 'm2', provider: 'p1', name: 'Model Two', thinkingLevels: ['off', 'max'] },
];

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-1',
    title: 'Fix login bug',
    jira_issue_url: null,
    repositories: [],
    pipeline_steps: ['resolve'],
    status: TaskStatus.pending,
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

interface StubOptions {
  preset?: Record<string, string>;
  thinkingPreset?: Record<string, string>;
  issue?: Issue;
}

function stubFetch({ preset = {}, thinkingPreset = {}, issue }: StubOptions = {}) {
  const baseIssue = issue ?? makeIssue();
  const iterations = [makeIteration()];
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
    if (url.endsWith('/iterations')) {
      if (init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(makeIteration({ id: 'iter-2', number: 2 }), {
            status: 201,
          }),
        );
      }
      return Promise.resolve(jsonResponse(iterations));
    }
    return Promise.resolve(jsonResponse(baseIssue));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function openIterationModal() {
  fireEvent.click(await screen.findByTestId('open-iteration-modal'));
  await screen.findByTestId('new-iteration-island');
}

function postBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const postCall = fetchMock.mock.calls.find(
    ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
  );
  expect(postCall).toBeTruthy();
  const [, init] = postCall as [string, RequestInit];
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

async function submitIteration(context: string) {
  setMarkdownEditorValue('Контекст итерации', context);
  fireEvent.click(
    screen.getByRole('button', { name: 'Запустить новую итерацию' }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('IterationFormModal — предзаполнение моделей по умолчанию', () => {
  it('глобальный пресет из настроек подставляется в селекты модалки', async () => {
    stubFetch({
      preset: { resolve: 'p1/m1' },
      thinkingPreset: { resolve: 'high' },
    });

    render(<TaskDetail issueId="issue-1" />);
    await openIterationModal();

    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m1');
    });
    expect(
      screen.getByLabelText('Уровень размышления для шага Исполнение'),
    ).toHaveValue('high');
  });

  it('модели задачи имеют приоритет над глобальным пресетом', async () => {
    stubFetch({
      preset: { resolve: 'p1/m1' },
      thinkingPreset: { resolve: 'high' },
      issue: makeIssue({
        step_models: { resolve: 'p1/m2' },
        step_thinking_levels: { resolve: 'off' },
      }),
    });

    render(<TaskDetail issueId="issue-1" />);
    await openIterationModal();

    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m2');
    });
    expect(
      screen.getByLabelText('Уровень размышления для шага Исполнение'),
    ).toHaveValue('off');
  });

  it('предзаполнение уходит в POST при создании итерации', async () => {
    const fetchMock = stubFetch({
      preset: { resolve: 'p1/m1' },
      thinkingPreset: { resolve: 'high' },
    });

    render(<TaskDetail issueId="issue-1" />);
    await openIterationModal();
    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m1');
    });

    await submitIteration('new attempt');

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ resolve: 'p1/m1' });
      expect(body.step_thinking_levels).toEqual({ resolve: 'high' });
    });
  });

  it('правка пользователя перебивает предзаполнение', async () => {
    const fetchMock = stubFetch({
      preset: { resolve: 'p1/m1' },
      thinkingPreset: { resolve: 'high' },
    });

    render(<TaskDetail issueId="issue-1" />);
    await openIterationModal();
    await waitFor(() => {
      expect(
        screen.getByLabelText('Модель для шага Исполнение'),
      ).toHaveValue('p1/m1');
    });

    fireEvent.change(screen.getByLabelText('Модель для шага Исполнение'), {
      target: { value: 'p1/m2' },
    });
    await submitIteration('new attempt');

    await waitFor(() => {
      const body = postBody(fetchMock);
      expect(body.step_models).toEqual({ resolve: 'p1/m2' });
    });
  });
});