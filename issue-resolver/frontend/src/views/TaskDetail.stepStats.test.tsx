import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import type { Issue, Iteration, SessionStats, StepRunWithLog } from '@issue-resolver/shared';
import TaskDetail, {
  formatStepDuration,
  shortPath,
  stepChangedFiles,
} from './TaskDetail';
import {
  formatAvgSpeed,
  formatInstantSpeed,
} from '../components/SessionStatsBar';
import { TaskStatus, StepRunStatus } from '@issue-resolver/shared';
import {
  ndjsonResponse,
  piText,
  piToolUse,
  piUsage,
  stepEventEnvelope,
} from '../test/pi-fixtures';

function makeIssue(): Issue {
  return {
    id: 'issue-1',
    title: 'Fix login bug',
    jira_issue_url: null,
    repositories: [],
    pipeline_steps: ['resolve'],
    status: TaskStatus.running,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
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

function makeStats(overrides: Partial<SessionStats> = {}): SessionStats {
  return {
    model: 'Claude Sonnet 4',
    userMessages: 1,
    assistantMessages: 1,
    toolCalls: 3,
    toolResults: 3,
    totalMessages: 6,
    tokens: { input: 1200, output: 500, cacheRead: 0, cacheWrite: 0, total: 1700 },
    cost: null,
    contextUsage: null,
    ...overrides,
  };
}

function makeStepRun(overrides: Partial<StepRunWithLog> = {}): StepRunWithLog {
  return {
    id: 'run-1',
    issue_id: 'issue-1',
    iteration_id: 'iter-1',
    step: 'resolve',
    attempt: 1,
    status: StepRunStatus.success,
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

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

function stubFetch(stepRuns: StepRunWithLog[]) {
  const issue = makeIssue();
  const iteration = makeIteration();
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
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

function emitStep(event: unknown): void {
  act(() => {
    FakeEventSource.instances[0].emit(
      stepEventEnvelope('run-1', event as never, { iterationId: 'iter-1' }),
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

describe('formatStepDuration', () => {
  it('секунды / минуты / часы, null и отрицательное → пусто', () => {
    expect(formatStepDuration(45_000)).toBe('45с');
    expect(formatStepDuration(192_000)).toBe('3м 12с');
    expect(formatStepDuration(3_720_000)).toBe('1ч 2м');
    expect(formatStepDuration(null)).toBe('');
    expect(formatStepDuration(-5)).toBe('');
  });
});

describe('shortPath', () => {
  const uuid = 'f39c613b-e75f-444e-b817-c1ae0a58b161';

  it('отбрасывает workspace-uuid вместе с абсолютным префиксом', () => {
    expect(
      shortPath(`/home/agent/.issue-resolver/workspaces/${uuid}/report.html`),
    ).toBe('report.html');
    expect(
      shortPath(`/home/agent/.issue-resolver/workspaces/${uuid}/src/app.ts`),
    ).toBe('src/app.ts');
    expect(shortPath(`${uuid}/report.html`)).toBe('report.html');
  });

  it('глубже двух сегментов после uuid → basename', () => {
    expect(
      shortPath(`/workspaces/${uuid}/src/components/deep/Foo.tsx`),
    ).toBe('Foo.tsx');
  });

  it('без uuid: абсолютный — последние два сегмента, относительный — как есть', () => {
    expect(shortPath('/workspace/shots/run-1')).toBe('shots/run-1');
    expect(shortPath('src/a.ts')).toBe('src/a.ts');
  });
});

describe('stepChangedFiles', () => {
  it('write/edit включены, read исключён, дубликаты и harness-маркер убраны', () => {
    const events = [
      piToolUse('1', 'write', { path: 'src/a.ts' }),
      piToolUse('2', 'edit', { path: 'src/b.tsx' }),
      piToolUse('3', 'read', { path: 'src/c.ts' }),
      piToolUse('4', 'edit', { path: 'src/a.ts' }),
      piToolUse('5', 'write', { path: '.issue-step-result.json' }),
    ];

    expect(stepChangedFiles(events)).toEqual(['src/a.ts', 'src/b.tsx']);
  });

  it('нет изменяющих tool_execution_start → пустой список', () => {
    const events = [piToolUse('1', 'read', { path: 'a.ts' }), piText('готово')];
    expect(stepChangedFiles(events)).toEqual([]);
  });
});

describe('TaskDetail — статистика карточки шага', () => {
  it('токены/модель/вызовы в формате ↑ / ↓ / кеш, без cost', async () => {
    stubFetch([
      makeStepRun({ stats: makeStats(), report: JSON.stringify({ status: 'pass', summary: 'ok' }) }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    const tokens = await screen.findByTestId('step-tokens');
    expect(tokens).toHaveTextContent('Claude Sonnet 4');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('1.2k');
    expect(within(tokens).getByTestId('session-token-out')).toHaveTextContent('500');
    expect(tokens.querySelectorAll('svg')).toHaveLength(3);
    expect(within(tokens).getByTestId('session-token-cache')).toHaveTextContent('0');
    expect(tokens).toHaveTextContent('3 вызовов');
    expect(tokens).not.toHaveTextContent('$');
  });

  it('contextUsage есть → CTX показан из run.stats', async () => {
    stubFetch([
      makeStepRun({
        stats: makeStats({
          contextUsage: { tokens: 42_000, contextWindow: 200_000, percent: 21 },
        }),
      }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    const tokens = await screen.findByTestId('step-tokens');
    expect(tokens).toHaveTextContent('CTX 21%');
  });

  it('running-шаг: live usage ассистента показывает строку без run.stats', async () => {
    stubFetch([makeStepRun({ status: StepRunStatus.running, stats: makeStats() })]);
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByTestId('step-session');

    emitStep(
      piText('работаю', {
        model: 'Claude Sonnet 4',
        usage: piUsage({ input: 1200, output: 500, totalTokens: 1700 }),
      }),
    );

    const tokens = await screen.findByTestId('step-tokens');
    expect(tokens).toHaveTextContent('Claude Sonnet 4');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('1.2k');
    expect(within(tokens).getByTestId('session-token-out')).toHaveTextContent('500');
    expect(tokens).toHaveTextContent('3 вызовов');
  });

  it('running-шаг: live usage даёт токены, вызовы деградируют до 0', async () => {
    stubFetch([makeStepRun({ status: StepRunStatus.running, stats: null })]);
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByTestId('step-session');

    emitStep({
      type: 'message_update',
      usage: piUsage({ input: 1500, totalTokens: 1500 }),
      assistantMessageEvent: { type: 'start' },
    });

    const tokens = await screen.findByTestId('step-tokens');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('1.5k');
    expect(within(tokens).getByTestId('session-token-out')).toHaveTextContent('0');
    expect(tokens).toHaveTextContent('0 вызовов');
  });

  it('чёрный блок шага не содержит session-stats, статистика — в футере', async () => {
    stubFetch([
      makeStepRun({ status: StepRunStatus.running, stats: makeStats(), report: null }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    const session = await screen.findByTestId('step-session');
    expect(within(session).queryByTestId('session-stats')).toBeNull();
    const tokens = await screen.findByTestId('step-tokens');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('1.2k');
  });

  it('статус отчёта — uppercase PASS', async () => {
    stubFetch([
      makeStepRun({ report: JSON.stringify({ status: 'pass', summary: 'всё ок' }) }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    const summary = await screen.findByTestId('step-summary');
    expect(summary).toHaveTextContent('PASS');
    expect(summary).toHaveTextContent('всё ок');
  });

  it('терминальная длительность из updated_at - created_at', async () => {
    stubFetch([
      makeStepRun({
        status: StepRunStatus.success,
        created_at: '2026-10-09T00:00:00.000Z',
        updated_at: '2026-10-09T00:00:45.000Z',
      }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('step-duration')).toHaveTextContent('45с');
  });

  it('aborted-шаг тоже показывает длительность', async () => {
    stubFetch([
      makeStepRun({
        status: StepRunStatus.aborted,
        created_at: '2026-10-09T00:00:00.000Z',
        updated_at: '2026-10-09T00:03:12.000Z',
      }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('step-duration')).toHaveTextContent('3м 12с');
  });

  it('файлы: write/edit перечислены, read не попадает', async () => {
    stubFetch([makeStepRun({ status: StepRunStatus.running })]);
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByTestId('step-session');

    emitStep(piToolUse('1', 'write', { path: 'src/a.ts' }));
    emitStep(piToolUse('2', 'edit', { path: 'src/b.tsx' }));
    emitStep(piToolUse('3', 'read', { path: 'src/c.ts' }));

    const files = await screen.findByTestId('step-files');
    expect(files).toHaveTextContent('Файлы: src/a.ts, src/b.tsx');
    expect(files).not.toHaveTextContent('src/c.ts');
  });

  it('workspace-uuid в пути срезается до repo-relative остатка', async () => {
    const uuid = 'f39c613b-e75f-444e-b817-c1ae0a58b161';
    stubFetch([makeStepRun({ status: StepRunStatus.running })]);
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByTestId('step-session');

    emitStep(
      piToolUse('1', 'write', {
        path: `/home/agent/.issue-resolver/workspaces/${uuid}/report.html`,
      }),
    );
    emitStep(
      piToolUse('2', 'edit', {
        path: `/home/agent/.issue-resolver/workspaces/${uuid}/src/app.ts`,
      }),
    );

    const files = await screen.findByTestId('step-files');
    expect(files).toHaveTextContent('Файлы: report.html, src/app.ts');
    expect(files).not.toHaveTextContent(uuid);
  });

  it('без изменений файлов → «Файлы не изменялись»', async () => {
    stubFetch([makeStepRun({ sessionId: null })]);
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('step-files')).toHaveTextContent(
      'Файлы не изменялись',
    );
  });

  it('артефакты отчёта: сценарии/findings и screenshots_dir', async () => {
    stubFetch([
      makeStepRun({
        report: JSON.stringify({
          status: 'pass',
          summary: 'ok',
          scenarios: [
            { name: 's1', status: 'pass' },
            { name: 's2', status: 'pass' },
          ],
          findings: [{ severity: 'minor', description: 'f1' }],
        }),
        screenshots_dir: '/workspace/shots/run-1',
      }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('step-artifacts')).toHaveTextContent(
      '2 сценариев · 1 findings',
    );
    expect(screen.getByTestId('step-screenshots')).toHaveTextContent('shots/run-1');
  });

  it('stats с avgTokensPerSecond → step-speed со средней', async () => {
    stubFetch([
      makeStepRun({
        status: StepRunStatus.running,
        stats: makeStats({ avgTokensPerSecond: 42 }),
      }),
    ]);
    render(<TaskDetail issueId="issue-1" />);
    await screen.findByTestId('step-session');

    emitStep({
      type: 'message_update',
      usage: piUsage({ input: 1500, totalTokens: 1500 }),
      assistantMessageEvent: { type: 'start' },
    });

    const tokens = await screen.findByTestId('step-tokens');
    const speed = within(tokens).getByTestId('step-speed');
    expect(speed).toHaveTextContent('avg 42 t/s');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('1.5k');
  });

  it('stats без avgTokensPerSecond → step-speed отсутствует', async () => {
    stubFetch([makeStepRun({ stats: makeStats() })]);
    render(<TaskDetail issueId="issue-1" />);

    const tokens = await screen.findByTestId('step-tokens');
    expect(within(tokens).queryByTestId('step-speed')).toBeNull();
    expect(tokens).toHaveTextContent('Claude Sonnet 4');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('1.2k');
    expect(tokens).toHaveTextContent('3 вызовов');
  });

  it('формат скорости: мгновенная — 1 знак, средняя — Math.round', () => {
    expect(formatInstantSpeed(63.5)).toBe('63.5');
    expect(formatInstantSpeed(42)).toBe('42.0');
    expect(formatAvgSpeed(42.4)).toBe('42');
    expect(formatAvgSpeed(42.6)).toBe('43');
  });

  it('многоагентная итерация: футер показывает агрегат run.stats и step-cost, не координаторские события', async () => {
    const refine = makeStepRun({
      id: 'run-refine',
      step: 'refine',
      status: StepRunStatus.success,
      report: JSON.stringify({
        status: 'pass',
        summary: 'stages',
        execution: {
          mode: 'stages',
          stages: [
            { index: 1, executors: 2, decomposition: ['бэк', 'фронт'] },
          ],
        },
      }),
    });
    const resolve = makeStepRun({
      status: StepRunStatus.success,
      stats: makeStats({
        toolCalls: 7,
        tokens: { input: 2400, output: 500, cacheRead: 10, cacheWrite: 5, total: 2915 },
        cost: 0.0123,
      }),
    });
    stubFetch([refine, resolve]);
    render(<TaskDetail issueId="issue-1" />);

    const tokens = await screen.findByTestId('step-tokens');
    expect(within(tokens).getByTestId('session-token-in')).toHaveTextContent('2.4k');
    expect(within(tokens).getByTestId('session-token-out')).toHaveTextContent('500');
    expect(tokens).toHaveTextContent('7 вызовов');
    expect(tokens).not.toHaveTextContent('coordinator-model');

    const cost = await screen.findByTestId('step-cost');
    expect(cost).toHaveTextContent('$0.0123');
  });

  it('single-шаг: футер показывает exec-время, модель и CTX одновременно', async () => {
    stubFetch([
      makeStepRun({
        status: StepRunStatus.success,
        created_at: '2026-10-09T00:00:00.000Z',
        updated_at: '2026-10-09T00:01:00.000Z',
        stats: makeStats({
          contextUsage: { tokens: 42_000, contextWindow: 200_000, percent: 21 },
        }),
      }),
    ]);
    render(<TaskDetail issueId="issue-1" />);

    expect(await screen.findByTestId('step-duration')).toHaveTextContent('1м');
    const tokens = await screen.findByTestId('step-tokens');
    expect(tokens).toHaveTextContent('Claude Sonnet 4');
    expect(tokens).toHaveTextContent('CTX 21%');
  });
});
