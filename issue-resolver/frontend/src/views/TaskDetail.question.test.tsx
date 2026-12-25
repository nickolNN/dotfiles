import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { Issue, Iteration, SessionQuestion, StepRunWithLog } from '@issue-resolver/shared';
import TaskDetail from './TaskDetail';
import { TaskStatus, StepRunStatus } from '@issue-resolver/shared';
import { ndjsonResponse } from '../test/pi-fixtures';

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-1',
    title: 'Fix login bug',
    jira_issue_url: null,
    repositories: [],
    pipeline_steps: ['resolve'],
    status: TaskStatus.running,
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
    status: TaskStatus.running,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    ...overrides,
  };
}

function question(overrides: Partial<SessionQuestion> = {}): SessionQuestion {
  return {
    id: 'q-1',
    method: 'select',
    title: 'Какой подход выбрать?',
    options: ['вариант-a', 'вариант-b'],
    ...overrides,
  };
}

function makeStepRun(
  overrides: Partial<StepRunWithLog> = {},
): StepRunWithLog {
  return {
    id: 'run-1',
    issue_id: 'issue-1',
    iteration_id: 'iter-1',
    step: 'resolve',
    attempt: 1,
    status: StepRunStatus.running,
    context: '',
    feedback: null,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    stdout: '',
    stderr: '',
    sessionId: null,
    stats: null,
    report: null,
    screenshots_dir: null,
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

function stubFetch(
  uiResponse: () => Promise<Response> = () =>
    Promise.resolve(jsonResponse({ ok: true })),
  stepRuns: StepRunWithLog[] = [makeStepRun()],
  iterationOverrides: Partial<Iteration> = {},
  answeredIds: string[] = [],
) {
  const issue = makeIssue();
  const iteration = makeIteration(iterationOverrides);

  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.endsWith('/ui-response')) {
      return uiResponse();
    }
    if (url.endsWith('/question-answers')) {
      return Promise.resolve(jsonResponse({ answered_ids: answeredIds }));
    }
    if (url.endsWith('/session')) {
      return Promise.resolve(ndjsonResponse([]));
    }
    if (url.endsWith('/step-runs')) {
      return Promise.resolve(jsonResponse(stepRuns));
    }
    if (url.endsWith('/iterations')) {
      return Promise.resolve(jsonResponse([iteration]));
    }
    return Promise.resolve(jsonResponse(issue));
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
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

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TaskDetail — интерактивный вопрос (inline)', () => {
  it('pending select-вопрос: inline с radio по options', async () => {
    stubFetch(undefined, [
      makeStepRun({
        questions: [{ type: 'question', ...question() }],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    expect(inline).toHaveTextContent('Какой подход выбрать?');
    expect(
      within(inline).getByRole('radio', { name: 'вариант-a' }),
    ).toBeChecked();
    expect(
      within(inline).getByRole('radio', { name: 'вариант-b' }),
    ).not.toBeChecked();
  });

  it('pending input-вопрос: inline с текстовым полем', async () => {
    stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-input',
              method: 'input',
              title: 'Имя ветки?',
              options: undefined,
              placeholder: 'feature/...',
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    const field = within(inline).getByLabelText('Ответ');
    expect(field).toHaveAttribute('placeholder', 'feature/...');
    expect(
      within(inline).getByRole('button', { name: 'Ответить' }),
    ).toBeDisabled();

    fireEvent.change(field, { target: { value: 'feature/login' } });
    expect(
      within(inline).getByRole('button', { name: 'Ответить' }),
    ).toBeEnabled();
  });

  it('live-вопрос приходит по SSE и появляется inline', async () => {
    stubFetch(undefined, [makeStepRun({ sessionId: null })]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));

    act(() => {
      FakeEventSource.instances[0].emit({
        type: 'step_event',
        issueId: 'issue-1',
        stepRunId: 'run-1',
        data: JSON.stringify({
          type: 'extension_ui_request',
          ...question({ id: 'q-live' }),
        }),
        ts: '2026-10-09T00:00:00.000Z',
      });
    });

    expect(await screen.findByTestId('inline-question')).toBeInTheDocument();
  });

  it('submit: POST /iterations/iter-1/ui-response с выбранным value', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({ questions: [{ type: 'question', ...question() }] }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    fireEvent.click(within(inline).getByRole('radio', { name: 'вариант-b' }));
    fireEvent.click(within(inline).getByRole('button', { name: 'Ответить' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(call).toBeTruthy();
      const [url, init] = call!;
      expect(String(url).endsWith('/iterations/iter-1/ui-response')).toBe(true);
      expect(JSON.parse(String(init?.body))).toEqual({
        id: 'q-1',
        value: 'вариант-b',
      });
    });
  });

  it('confirm: кнопка «Да» шлёт confirmed:true', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-confirm',
              method: 'confirm',
              title: 'Продолжать?',
              options: undefined,
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    expect(
      within(inline).getByRole('button', { name: 'Да' }),
    ).toBeInTheDocument();
    fireEvent.click(within(inline).getByRole('button', { name: 'Да' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-confirm',
        confirmed: true,
      });
    });
  });

  it('cancel: «Отмена» шлёт cancelled:true', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({ questions: [{ type: 'question', ...question() }] }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    fireEvent.click(within(inline).getByTestId('question-cancel'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-1',
        cancelled: true,
      });
    });
  });

  it('все неотвеченные вопросы видны одновременно стеком', async () => {
    stubFetch(undefined, [
      makeStepRun({
        questions: [
          { type: 'question', ...question({ id: 'q-1', title: 'Первый?' }) },
          { type: 'question', ...question({ id: 'q-2', title: 'Второй?' }) },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findAllByTestId('inline-question');
    expect(inline).toHaveLength(2);
    expect(inline[0]).toHaveTextContent('Первый?');
    expect(inline[1]).toHaveTextContent('Второй?');
    expect(screen.queryByTestId('step-pending-question')).toBeNull();
  });

  it('отвеченный вопрос исчезает — остаётся следующий', async () => {
    stubFetch(undefined, [
      makeStepRun({
        questions: [
          { type: 'question', ...question({ id: 'q-1', title: 'Первый?' }) },
          { type: 'question', ...question({ id: 'q-2', title: 'Второй?' }) },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findAllByTestId('inline-question');
    expect(inline).toHaveLength(2);

    fireEvent.click(
      within(inline[0]).getByRole('button', { name: 'Ответить' }),
    );

    await waitFor(() => {
      const remaining = screen.getAllByTestId('inline-question');
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toHaveTextContent('Второй?');
      expect(remaining[0]).not.toHaveTextContent('Первый?');
    });
  });

  it('шаг pending, итерация running: inline-вопрос и radio кликабелен', async () => {
    stubFetch(
      undefined,
      [
        makeStepRun({
          status: StepRunStatus.pending,
          questions: [{ type: 'question', ...question() }],
        }),
      ],
      { status: TaskStatus.running },
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    const optionB = within(inline).getByRole('radio', { name: 'вариант-b' });
    expect(optionB).not.toBeChecked();

    fireEvent.click(optionB);
    expect(optionB).toBeChecked();
    expect(
      within(inline).getByRole('radio', { name: 'вариант-a' }),
    ).not.toBeChecked();
  });

  it('завершённая итерация: персистентный вопрос не всплывает', async () => {
    stubFetch(
      undefined,
      [
        makeStepRun({
          status: StepRunStatus.success,
          questions: [{ type: 'question', ...question() }],
        }),
      ],
      { status: TaskStatus.completed },
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');
    await screen.findByText('Результат отсутствует.');

    expect(screen.queryByTestId('inline-question')).toBeNull();
  });

  it('серверный ответ гасит вопрос после перезагрузки (итерация running)', async () => {
    const fetchMock = stubFetch(
      undefined,
      [
        makeStepRun({
          status: StepRunStatus.running,
          questions: [{ type: 'question', ...question({ id: 'q-1' }) }],
        }),
      ],
      { status: TaskStatus.running },
      ['q-1'],
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith('/question-answers'),
        ),
      ).toBe(true);
    });
    await screen.findAllByTestId('step-run-log');

    expect(screen.queryByTestId('inline-question')).toBeNull();
  });

  it('неотвеченный вопрос завершённого шага не всплывает (итерация running)', async () => {
    stubFetch(
      undefined,
      [
        makeStepRun({
          status: StepRunStatus.success,
          questions: [{ type: 'question', ...question({ id: 'q-done' }) }],
        }),
      ],
      { status: TaskStatus.running },
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');
    await screen.findAllByTestId('step-run-log');

    expect(screen.queryByTestId('inline-question')).toBeNull();
  });

  it('неотвеченный вопрос активного шага появляется inline (итерация running)', async () => {
    stubFetch(
      undefined,
      [
        makeStepRun({
          status: StepRunStatus.running,
          questions: [{ type: 'question', ...question({ id: 'q-active' }) }],
        }),
      ],
      { status: TaskStatus.running },
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    expect(await screen.findByTestId('inline-question')).toBeInTheDocument();
  });

  it('неотвеченный вопрос шага needs_input появляется inline при открытии задачи', async () => {
    stubFetch(
      undefined,
      [
        makeStepRun({
          status: StepRunStatus.needs_input,
          questions: [{ type: 'question', ...question({ id: 'q-blocked' }) }],
        }),
      ],
      { status: TaskStatus.running },
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    expect(inline).toHaveTextContent('Какой подход выбрать?');
  });

  it('SSE iteration_status:question перечитывает step runs', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({ status: StepRunStatus.running, sessionId: null }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));

    const stepRunsCalls = () =>
      fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith('/step-runs'),
      ).length;
    const before = stepRunsCalls();

    act(() => {
      FakeEventSource.instances[0].emit({
        type: 'iteration_status',
        issueId: 'issue-1',
        iterationId: 'iter-1',
        data: JSON.stringify({
          iterationId: 'iter-1',
          status: 'question',
          needsInput: true,
        }),
        ts: '2026-10-09T00:00:00.000Z',
      });
    });

    await waitFor(() => expect(stepRunsCalls()).toBeGreaterThan(before));
  });

  it('ошибка отправки: показывает text-[#FF0033] баннер', async () => {
    stubFetch(
      () =>
        Promise.resolve(
          jsonResponse(
            { error: 'no active step session' },
            { ok: false, status: 409 },
          ),
        ),
      [makeStepRun({ questions: [{ type: 'question', ...question() }] })],
    );

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    fireEvent.click(
      within(await screen.findByTestId('inline-question')).getByRole('button', {
        name: 'Ответить',
      }),
    );

    const banner = await screen.findByTestId('question-error');
    expect(banner).toHaveTextContent('no active step session');
    expect(banner.className).toContain('text-[#FF0033]');
  });

  it('input: автофокус, каретка в конец и Enter отправляет значение', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-input',
              method: 'input',
              title: 'Имя ветки?',
              options: undefined,
              prefill: 'feature/',
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const input = (await screen.findByLabelText('Ответ')) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.value).toBe('feature/');
    expect(input.selectionStart).toBe(input.value.length);

    fireEvent.change(input, { target: { value: 'feature/login' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-input',
        value: 'feature/login',
      });
    });
  });

  it('input: Enter на пустом значении не отправляет', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-input-empty',
              method: 'input',
              title: 'Имя ветки?',
              options: undefined,
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const input = (await screen.findByLabelText('Ответ')) as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.keyDown(input, { key: 'Enter' });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => init?.method === 'POST',
      ),
    ).toBe(false);
  });

  it('editor: Ctrl+Enter отправляет, обычный Enter — нет', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-editor',
              method: 'editor',
              title: 'Опиши изменения',
              options: undefined,
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const textarea = (await screen.findByLabelText(
      'Ответ',
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    fireEvent.change(textarea, { target: { value: 'первая строка' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === 'POST'),
    ).toBe(false);

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-editor',
        value: 'первая строка',
      });
    });
  });

  it('select: radio в фокусе на маунте, Enter отправляет первый вариант', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          { type: 'question', ...question({ id: 'q-select-enter' }) },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const inline = await screen.findByTestId('inline-question');
    const first = within(inline).getByRole('radio', { name: 'вариант-a' });
    await waitFor(() => expect(document.activeElement).toBe(first));

    fireEvent.keyDown(first, { key: 'Enter' });

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-select-enter',
        value: 'вариант-a',
      });
    });
  });

  it('round: editor с grilling-разметкой даёт поле на каждый вопрос', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-round',
              method: 'editor',
              title: 'Раунд 1',
              options: undefined,
              prefill:
                '❓ **Q1** - **Scope**: one screen?\n\n➡️ One screen.\n\n' +
                '❓ **Q2** - **Priority**: now?\n\n➡️ Now.',
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const form = await screen.findByTestId('round-form');
    const q1 = within(form).getByLabelText('Ответ Q1') as HTMLTextAreaElement;
    const q2 = within(form).getByLabelText('Ответ Q2') as HTMLTextAreaElement;
    expect(q1.value).toBe('One screen.');
    expect(q2.value).toBe('Now.');

    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-round',
        value: 'Q1: One screen.\n\nQ2: Now.',
      });
    });
  });

  it('round: правка одного ответа меняет только его', async () => {
    const fetchMock = stubFetch(undefined, [
      makeStepRun({
        questions: [
          {
            type: 'question',
            ...question({
              id: 'q-round-edit',
              method: 'editor',
              title: 'Раунд 1',
              options: undefined,
              prefill:
                '❓ **Q1** - **A**: x?\n\n➡️ rec1\n\n' +
                '❓ **Q2** - **B**: y?\n\n➡️ rec2',
            }),
          },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    const form = await screen.findByTestId('round-form');
    fireEvent.change(within(form).getByLabelText('Ответ Q2'), {
      target: { value: 'my answer' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          init?.method === 'POST' && String(url).endsWith('/ui-response'),
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        id: 'q-round-edit',
        value: 'Q1: rec1\n\nQ2: my answer',
      });
    });
  });

  it('вопрос без questions-store и без live не показывается', async () => {
    stubFetch(undefined, [makeStepRun({ sessionId: null })]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');

    expect(screen.queryByTestId('inline-question')).toBeNull();
  });

  it('персистентный вопрос из questions показывается вместе с live-вопросом', async () => {
    stubFetch(undefined, [
      makeStepRun({
        questions: [
          { type: 'question', ...question({ id: 'q-stored', title: 'Персистентный?' }) },
        ],
      }),
    ]);

    render(<TaskDetail issueId="issue-1" />);
    await screen.findByText('Fix login bug');
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));

    act(() => {
      FakeEventSource.instances[0].emit({
        type: 'step_event',
        issueId: 'issue-1',
        stepRunId: 'run-1',
        data: JSON.stringify({
          type: 'extension_ui_request',
          ...question({ id: 'q-live-2', title: 'Живой?' }),
        }),
        ts: '2026-10-09T00:00:00.000Z',
      });
    });

    expect(await screen.findByText('Персистентный?')).toBeInTheDocument();
    expect((await screen.findAllByText('Живой?')).length).toBeGreaterThan(0);
  });
});