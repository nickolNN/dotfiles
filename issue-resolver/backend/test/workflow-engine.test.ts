import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionPlan, Iteration, PipelineStep, PiLiveEvent, SessionNoticeEvent, SessionQuestionEvent, SessionStats, SSEEvent, StepExecutionResult, StepOutput, StepReportFinding, StepRun } from '@issue-resolver/shared';
import {
  MAX_PIPELINE_ATTEMPTS,
  MAX_SELF_RETRIES,
  parseStepReport,
  ExecutionMode,
  TaskStatus,
  StepReportStatus,
  StepRunStatus,
} from '@issue-resolver/shared';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import type {
  IterationTerminalOutcome,
  RunIterationInput,
  StepRunStore,
  WorkflowDeps,
} from '../src/workflow/engine';
import { runIteration } from '../src/workflow/engine';
import { STEP_FAILURE_TEXT } from '../src/workflow/step-failure';
import { featureBranchName } from '../src/workflow/engine';

const NOW = '2026-01-01T00:00:00.000Z';

class InMemoryStepRunStore implements StepRunStore {
  readonly runs: StepRun[] = [];
  readonly outputs: (StepOutput & { notices: SessionNoticeEvent[] })[] = [];
  readonly persistedEvents = new Map<string, (SessionQuestionEvent | SessionNoticeEvent)[]>();
  private seq = 0;

  async appendStepRunEvent(
    id: string,
    event: SessionQuestionEvent | SessionNoticeEvent,
  ): Promise<void> {
    const events = this.persistedEvents.get(id) ?? [];
    events.push(event);
    this.persistedEvents.set(id, events);
  }

  async createStepRun(input: {
    issueId?: string;
    iterationId: string | null;
    step: PipelineStep;
    attempt: number;
    context: string;
  }): Promise<StepRun> {
    const run: StepRun = {
      id: `run-${++this.seq}`,
      issue_id: input.issueId ?? 'issue-1',
      iteration_id: input.iterationId,
      step: input.step,
      attempt: input.attempt,
      status: StepRunStatus.pending,
      context: input.context,
      feedback: null,
      created_at: NOW,
      updated_at: NOW,
    };
    this.runs.push(run);
    return run;
  }

  async updateStepRun(
    id: string,
    patch: { status?: StepRunStatus; feedback?: string | null },
  ): Promise<StepRun> {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (!run) throw new Error(`step run not found: ${id}`);
    if (patch.status !== undefined) run.status = patch.status;
    if ('feedback' in patch) run.feedback = patch.feedback ?? null;
    run.updated_at = NOW;
    return run;
  }

  async createStepOutput(input: {
    stepRunId: string;
    report: string;
    screenshotsDir?: string;
    stdout?: string;
    stderr?: string;
    notices?: SessionNoticeEvent[];
    stats?: SessionStats | null;
  }): Promise<StepOutput> {
    const output: StepOutput & { notices: SessionNoticeEvent[] } = {
      id: `out-${++this.seq}`,
      step_run_id: input.stepRunId,
      report: input.report,
      screenshots_dir: input.screenshotsDir ?? null,
      stdout: input.stdout ?? '',
      stderr: input.stderr ?? '',
      notices: input.notices ?? [],
      stats: input.stats ?? null,
      created_at: NOW,
      updated_at: NOW,
    };
    this.outputs.push(output);
    return output;
  }
}

const makeDeps = () => {
  const container = new FakeContainerController();
  const git = new FakeGitService();
  const pi = new FakePiRunner();
  const sse = new InMemorySseHub();
  const store = new InMemoryStepRunStore();
  const mr = new FakeMrClient();
  const control = new InMemoryStepSessionRegistry();
  const deps: WorkflowDeps = { container, git, pi, sse, store, mr, control };
  return { deps, container, git, pi, sse, store, mr, control };
};

const makeInput = (
  steps: PipelineStep[],
  model?: string,
  desiredResult?: 'md' | 'html',
): RunIterationInput => ({
  issue: {
    id: 'issue-1',
    title: 'Fix bug',
    pipelineSteps: steps,
    desiredResult,
  },
  iteration: {
    id: 'iter-1',
    issue_id: 'issue-1',
    number: 1,
    context: 'context text',
    review_context: '',
    is_review_need: false,
    steps,
    status: TaskStatus.running,
    created_at: NOW,
    updated_at: NOW,
  } satisfies Iteration,
  repositories: [
    { id: 'repo-row-1', repository_url: 'https://example.com/a.git', base_branch: 'main' },
  ],
  preparedRepoWorkspaces: [
    {
      repoUrl: 'https://example.com/a.git',
      path: '/workspaces/issue-1/a',
      branch: 'main',
    },
  ],
  model,
});

const noReport = (
  step: PipelineStep,
  exitCode = 0,
): StepExecutionResult => ({
  step,
  exitCode,
  report: null,
  stdout: `${step} out`,
  stderr: '',
});

const pass = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: `${step} ok` },
  stdout: `${step} out`,
  stderr: '',
});

const fail = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 1,
  report: { status: StepReportStatus.fail, summary: `${step} no` },
  stdout: '',
  stderr: `${step} err`,
});

const blockingFail = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 1,
  report: {
    status: StepReportStatus.fail,
    summary: `${step} found a blocking defect`,
    findings: [{ severity: 'major', title: `${step} defect` }],
  },
  stdout: '',
  stderr: `${step} err`,
});

const blockedWithCritical = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: {
    status: StepReportStatus.blocked,
    summary: `${step} needs a decision`,
    findings: [{ severity: 'critical', title: `${step} blocker` }],
  },
  stdout: '',
  stderr: '',
});

const planFail = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 1,
  report: {
    status: StepReportStatus.fail,
    summary: `${step} plan-level blocker`,
    findings: [{ severity: 'critical', kind: 'plan', title: `${step} wrong approach` }],
  },
  stdout: '',
  stderr: `${step} err`,
});

const decisionFail = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 1,
  report: {
    status: StepReportStatus.fail,
    summary: `${step} irreversible decision`,
    findings: [{ severity: 'critical', kind: 'decision', title: `${step} irreversible choice` }],
  },
  stdout: '',
  stderr: `${step} err`,
});

const minorOnlyFail = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 1,
  report: {
    status: StepReportStatus.fail,
    summary: `${step} found nits only`,
    findings: [
      { severity: 'minor', title: 'typo' },
      { severity: 'low', title: 'stale comment' },
    ] satisfies StepReportFinding[],
  },
  stdout: '',
  stderr: `${step} err`,
});

const aborted = (step: PipelineStep): StepExecutionResult => ({
  ...fail(step),
  aborted: true,
});

const trace = (store: InMemoryStepRunStore): string[] =>
  store.runs.map((run) => `${run.step}#${run.attempt}:${run.status}`);

const enqueueSelfRetries = (
  pi: FakePiRunner,
  result: StepExecutionResult,
): void => {
  const attempts = (MAX_SELF_RETRIES.resolve ?? 0) + 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    pi.enqueue({ ...result });
  }
};

const errorNotices = (events: SSEEvent[]): SessionNoticeEvent[] =>
  events
    .filter((event) => event.type === 'step_event')
    .map((event) => JSON.parse(event.data) as SessionNoticeEvent)
    .filter((event) => event.type === 'notice' && event.level === 'error');

describe('runIteration — один шаг', () => {
  it('resolve успех → completed, stepRun success, output создан, SSE-события', async () => {
    const { deps, store, sse, pi, git } = makeDeps();
    pi.enqueue(pass('resolve'));

    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success']);

    expect(store.outputs).toHaveLength(1);
    expect(store.outputs[0].step_run_id).toBe(store.runs[0].id);
    expect(store.outputs[0].stdout).toBe('resolve out');
    expect(store.outputs[0].stderr).toBe('');
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'pass',
      summary: 'resolve ok',
    });

    const statuses = events
      .filter((event) => event.type === 'step_status')
      .map((event) => event.data);
    const runningPayload = statuses
      .filter((data) => data.startsWith('{'))
      .map((data) => JSON.parse(data) as { status: string })
      .find((payload) => payload.status === 'running');
    expect(runningPayload).toBeDefined();
    expect(statuses).toContain('success');
    expect(
      events.some((event) => event.type === 'log' && event.stream === 'stdout'),
    ).toBe(true);

    expect(git.prepares).toEqual([]);
    expect(pi.calls[0].containerName).toBe('issue-resolver-issue-1');
  });

  it('статус running пишется в store во время шага (не только в SSE)', async () => {
    const { deps, store } = makeDeps();
    const observed: StepRunStatus[] = [];
    deps.pi = {
      run: async () => {
        observed.push(store.runs[0].status);
        return pass('resolve');
      },
    };

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(observed).toEqual(['running']);
    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success']);
  });

  it('падение шага перезаписывает running на failed', async () => {
    const { deps, store } = makeDeps();
    const observed: StepRunStatus[] = [];
    deps.pi = {
      run: async () => {
        observed.push(store.runs[store.runs.length - 1]?.status ?? StepRunStatus.pending);
        return fail('resolve');
      },
    };

    await runIteration(deps, makeInput(['resolve']));

    expect(observed[0]).toBe('running');
    expect(trace(store)).toEqual([
      'resolve#1:failed',
      'resolve#2:failed',
      'resolve#3:failed',
      'resolve#4:failed',
    ]);
  });

  it('prompt детерминирован: содержит шаг и контекст итерации', async () => {    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(pi.calls[0].prompt).toContain('resolve');
    expect(pi.calls[0].prompt).toContain('context text');
  });

  it('previousOutcome пробрасывается в промпт шага', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, {
      ...makeInput(['resolve']),
      previousOutcome: 'Previous iteration #1 (status pass): done.\nResult document:\nX',
    });

    expect(pi.calls[0].prompt).toContain(
      'Previous iteration outcome (build on it, do not redo from scratch):',
    );
    expect(pi.calls[0].prompt).toContain(
      'Previous iteration #1 (status pass): done.',
    );
  });

  it('desiredResult html → resolve prompt HE содержит report.html (это удел менеджера)', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve'], undefined, 'html'));

    expect(pi.calls[0].prompt).not.toContain('report.html');
    expect(pi.calls[0].prompt).not.toContain('Write \`report.md\`');
  });

  it('desiredResult не задан → resolve prompt HE требует report.md и report.html', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(pi.calls[0].prompt).not.toContain('Write \`report.md\`');
    expect(pi.calls[0].prompt).not.toContain('report.html');
  });

  it('devServerPort → test-промпт несёт URL живого приложения', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('test'));

    await runIteration(deps, { ...makeInput(['test']), devServerPort: 4321 });

    expect(pi.calls[0].prompt).toContain('http://localhost:4321');
  });

  it('без devServerPort → test-промпт велит поднять приложение самому', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('test'));

    await runIteration(deps, makeInput(['test']));

    expect(pi.calls[0].prompt).toContain('No dev server is running');
  });

  it('pr-промпт несёт цели публикации: рабочая копия + base-ветка + create_mr', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('pr'));

    await runIteration(deps, {
      ...makeInput(['pr']),
      repositories: [
        {
          id: 'repo-row-1',
          repository_url: 'https://example.com/a.git',
          base_branch: 'release-7',
          create_mr: true,
        },
      ],
    });

    expect(pi.calls[0].prompt).toContain(
      '/workspaces/issue-1/a — repository_url `https://example.com/a.git`, base `release-7`, create MR: yes',
    );
    expect(pi.calls[0].prompt).toContain('git status --porcelain');
    expect(pi.calls[0].prompt).not.toContain('<base>...HEAD');
  });

  it('прокидывает registry/stepRunId/iterationId живого шага в pi.run', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    const options = pi.calls[0].options;
    expect(options?.stepRunId).toBe(store.runs[0].id);
    expect(options?.iterationId).toBe('iter-1');
    expect(options?.issueId).toBe('issue-1');
    expect(options?.registry).toBe(deps.control);
  });

  it('resolve fail → после self-retry с defaultSuccess → completed', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(fail('resolve'));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:failed', 'resolve#2:success']);
    expect(pi.calls).toHaveLength(2);
  });

  it('resolve fail ×4 (исчерпаны self-retry) → iteration failed', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(fail('resolve'));
    pi.enqueue(fail('resolve'));
    pi.enqueue(fail('resolve'));
    pi.enqueue(fail('resolve'));

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:failed',
      'resolve#2:failed',
      'resolve#3:failed',
      'resolve#4:failed',
    ]);
    expect(pi.calls).toHaveLength(4);
  });

  it('stdout/stderr прокидываются в createStepOutput (с self-retry)', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(fail('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(store.outputs).toHaveLength(2);
    expect(store.outputs[0].stderr).toBe('resolve err');
    expect(store.outputs[1].stdout).toBe('');
  });

  it('pi-события пробрасываются живьём в step_event, блоб не пишется', async () => {
    const { deps, store, pi } = makeDeps();
    const sessionEvents: PiLiveEvent[] = [
      {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hi' },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'c1',
        toolName: 'bash',
        args: { command: 'pwd' },
      },
    ];
    pi.enqueue(
      {
        step: 'resolve',
        exitCode: 0,
        report: { status: StepReportStatus.pass, summary: 'ok' },
        stdout: 'hi',
        stderr: '',
      },
      sessionEvents,
    );

    const seen: SSEEvent[] = [];
    deps.sse.subscribe('iter-1', (event) => seen.push(event));

    await runIteration(deps, makeInput(['resolve']));

    expect(store.outputs[0]).not.toHaveProperty('events');
    const stepEvents = seen.filter((event) => event.type === 'step_event');
    expect(stepEvents).toHaveLength(2);
    expect(stepEvents[0].stepRunId).toBe(store.runs[0].id);
    expect(JSON.parse(stepEvents[0].data)).toEqual(sessionEvents[0]);
    expect(JSON.parse(stepEvents[1].data)).toEqual(sessionEvents[1]);
  });

  it('вопрос агента → question, ответ → running (хук статуса задачи)', async () => {
    const { deps, pi } = makeDeps();
    const statuses: Array<'question' | 'running'> = [];
    deps.onQuestionStatus = (status) => statuses.push(status);
    pi.enqueue(
      {
        step: 'resolve',
        exitCode: 0,
        report: { status: StepReportStatus.pass, summary: 'ok' },
        stdout: '',
        stderr: '',
      },
      [
        { type: 'extension_ui_request', id: 'q1', method: 'select', title: 'Выбор?' },
        { type: 'question_answered', questionId: 'q1', answer: 'A' },
      ],
    );

    await runIteration(deps, makeInput(['resolve']));

    expect(statuses).toEqual(['question', 'running']);
  });

  it('stats прокидываются в createStepOutput', async () => {
    const { deps, store, pi } = makeDeps();
    const stats: SessionStats = {
      sessionId: 's1',
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: 2,
      tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
      cost: 0.1,
      contextUsage: { tokens: 5, contextWindow: 100, percent: 5 },
    };
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: { status: StepReportStatus.pass, summary: 'ok' },
      stdout: '',
      stderr: '',
      stats,
    });

    await runIteration(deps, makeInput(['resolve']));

    expect(store.outputs[0].stats).toEqual(stats);
  });

  it('refine blocked + exit 0 → needs_input (только планирование паркует)', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue({
      step: 'refine',
      exitCode: 0,
      report: { status: StepReportStatus.blocked, summary: 'need input' },
      stdout: '',
      stderr: '',
    });

    const result = await runIteration(deps, makeInput(['refine']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: true });
    expect(trace(store)).toEqual(['refine#1:needs_input']);
  });

  it('resolve blocked → failed, не паркует пользователя', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: { status: StepReportStatus.blocked, summary: 'need input' },
      stdout: '',
      stderr: '',
    });

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result.needsInput).toBe(false);
    expect(trace(store)[0]).toBe('resolve#1:failed');
  });
});

describe('runIteration — канонический порядок шагов', () => {
  it('входящий порядок resolve→refine исполняется как refine→resolve', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('refine'));
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['resolve', 'refine']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['refine#1:success', 'resolve#1:success']);
    expect(pi.calls).toHaveLength(2);
  });

  it('дубли шагов схлопываются, порядок остаётся каноническим', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    const result = await runIteration(
      deps,
      makeInput(['review', 'resolve', 'resolve', 'review']),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success', 'review#1:success']);
    expect(pi.calls).toHaveLength(2);
  });
});

describe('runIteration — автономия после refine (replan / decision)', () => {
  it('plan-блокер review → автономный re-refine → resolve → review pass', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('refine'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(planFail('review'));
    pi.enqueue(pass('refine'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    const result = await runIteration(
      deps,
      makeInput(['refine', 'resolve', 'review']),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:success',
      'resolve#1:success',
      'review#1:failed',
      'refine#2:success',
      'resolve#2:success',
      'review#2:success',
    ]);

    const refineCalls = pi.calls.filter((call) =>
      call.prompt.startsWith('Pipeline step: refine.'),
    );
    expect(refineCalls).toHaveLength(2);
    expect(refineCalls[0].options?.round).toBe(true);
    expect(refineCalls[0].options?.autonomous).toBeFalsy();
    expect(refineCalls[1].options?.round).toBe(false);
    expect(refineCalls[1].options?.autonomous).toBe(true);
    expect(refineCalls[1].prompt).toContain('AUTONOMOUS RE-PLAN');
  });

  it('decision-блокер review → terminal failed, без вопроса и без retry', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(decisionFail('review'));

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success', 'review#1:failed']);
  });

  it('autonomous refine не паркуется и не спрашивает даже на self-retry (A+F)', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('refine'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(planFail('review'));
    for (let i = 0; i < 4; i += 1) pi.enqueue(blockedWithCritical('refine'));

    const result = await runIteration(
      deps,
      makeInput(['refine', 'resolve', 'review']),
    );

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    const refineCalls = pi.calls.filter((call) =>
      call.prompt.startsWith('Pipeline step: refine.'),
    );
    expect(refineCalls.length).toBeGreaterThan(1);
    expect(refineCalls[0].options?.round).toBe(true);
    for (const call of refineCalls.slice(1)) {
      expect(call.options?.round).toBe(false);
      expect(call.options?.autonomous).toBe(true);
    }
  });
});

describe('runIteration — отчёт из файла .issue-step-result.json', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  const withWorkspace = async (
    reportContent?: string,
  ): Promise<{ root: string; dir: string }> => {
    const root = await mkdtemp(join(tmpdir(), 'issue-engine-'));
    roots.push(root);
    const dir = join(root, 'issue-1');
    await mkdir(dir, { recursive: true });
    if (reportContent !== undefined) {
      await writeFile(join(dir, '.issue-step-result.json'), reportContent);
    }
    return { root, dir };
  };

  const piWritesDuringRun = (
    pi: FakePiRunner,
    writes: () => [string, string][],
  ): void => {
    const run = pi.run.bind(pi);
    pi.run = async (containerName, prompt, options) => {
      const result = await run(containerName, prompt, options);
      for (const [path, content] of writes()) await writeFile(path, content);
      return result;
    };
  };

  it('нет файла и result.report=null → шаг failed с причиной no_report, а не success', async () => {
    const { deps, store, pi, sse } = makeDeps();
    const { root } = await withWorkspace();
    deps.workspaceRoot = root;
    enqueueSelfRetries(pi, noReport('resolve'));
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:failed',
      'resolve#2:failed',
      'resolve#3:failed',
      'resolve#4:failed',
    ]);
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: STEP_FAILURE_TEXT.no_report,
    });
    expect(errorNotices(events)).toContainEqual({
      type: 'notice',
      level: 'error',
      message: STEP_FAILURE_TEXT.no_report,
    });
  });

  it('модель не отвечала → failed с причиной no_model_reply и notice в живой лог', async () => {
    const { deps, store, pi, sse } = makeDeps();
    const { root } = await withWorkspace();
    deps.workspaceRoot = root;
    enqueueSelfRetries(pi, { ...noReport('resolve'), modelReplied: false });
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));

    await runIteration(deps, makeInput(['resolve']));

    expect(trace(store)[0]).toBe('resolve#1:failed');
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: STEP_FAILURE_TEXT.no_model_reply,
    });
    expect(errorNotices(events)).toContainEqual({
      type: 'notice',
      level: 'error',
      message: STEP_FAILURE_TEXT.no_model_reply,
    });
  });

  it('отчёт pass от агента, который не получил ответа модели, перекрывается fail', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    deps.workspaceRoot = root;
    piWritesDuringRun(pi, () => [
      [
        join(dir, '.issue-step-result.json'),
        JSON.stringify({ status: 'pass', summary: 'всё хорошо' }),
      ],
    ]);
    enqueueSelfRetries(pi, { ...noReport('resolve'), modelReplied: false });

    await runIteration(deps, makeInput(['resolve']));

    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: `${STEP_FAILURE_TEXT.no_model_reply} (отчёт шага: всё хорошо)`,
    });
  });

  it('свежий отчёт без modelReplied → success (неизвестность не считается молчанием)', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    deps.workspaceRoot = root;
    piWritesDuringRun(pi, () => [
      [
        join(dir, '.issue-step-result.json'),
        JSON.stringify({ status: 'pass', summary: 'готово' }),
      ],
    ]);
    pi.enqueue(noReport('resolve'));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success']);
  });

  it('отчёт предыдущего шага не считается свежим → failed/no_report', async () => {
    const { deps, store, pi } = makeDeps();
    const { root } = await withWorkspace(
      JSON.stringify({ status: 'pass', summary: 'отчёт прошлого шага' }),
    );
    deps.workspaceRoot = root;
    enqueueSelfRetries(pi, noReport('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(trace(store)[0]).toBe('resolve#1:failed');
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: STEP_FAILURE_TEXT.no_report,
    });
  });

  it('каталог screenshots/ шага → screenshots_dir в output (строка UI «Скриншоты»)', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    await mkdir(join(dir, 'screenshots'), { recursive: true });
    deps.workspaceRoot = root;
    pi.enqueue(pass('test'));

    await runIteration(deps, makeInput(['test']));

    expect(store.outputs[0].screenshots_dir).toBe('screenshots');
  });

  it('нет каталога screenshots/ → screenshots_dir null', async () => {
    const { deps, store, pi } = makeDeps();
    const { root } = await withWorkspace();
    deps.workspaceRoot = root;
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(store.outputs[0].screenshots_dir).toBeNull();
  });

  it('файл {status:fail,summary} перекрывает result.report → 4 попытки fail, self-retry исчерпаны', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    deps.workspaceRoot = root;
    piWritesDuringRun(pi, () => [
      [
        join(dir, '.issue-step-result.json'),
        JSON.stringify({ status: 'fail', summary: 'найдено 3 дефекта' }),
      ],
    ]);
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:failed',
      'resolve#2:failed',
      'resolve#3:failed',
      'resolve#4:failed',
    ]);
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: 'найдено 3 дефекта',
    });
  });

  it('файл {status:blocked} refine → needs_input', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    deps.workspaceRoot = root;
    piWritesDuringRun(pi, () => [
      [
        join(dir, '.issue-step-result.json'),
        JSON.stringify({ status: 'blocked', summary: 'нужен доступ' }),
      ],
    ]);
    pi.enqueue(noReport('refine'));

    const result = await runIteration(deps, makeInput(['refine']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: true });
    expect(trace(store)).toEqual(['refine#1:needs_input']);
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'blocked',
      summary: 'нужен доступ',
    });
  });

  it('битый JSON не роняет прогон, но шаг failed: отчёта нет — проверять нечего', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    deps.workspaceRoot = root;
    piWritesDuringRun(pi, () => [[join(dir, '.issue-step-result.json'), '{not json']]);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      pi.enqueue(noReport('resolve'));
    }

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)[0]).toBe('resolve#1:failed');
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: STEP_FAILURE_TEXT.no_report,
    });
  });

  it('отчёт, записанный в клон репозитория, читается: клон — тоже рабочая папка', async () => {
    const { deps, store, pi } = makeDeps();
    const { root, dir } = await withWorkspace();
    await mkdir(join(dir, 'app'), { recursive: true });
    deps.workspaceRoot = root;
    piWritesDuringRun(pi, () => [
      [
        join(dir, 'app', '.issue-step-result.json'),
        JSON.stringify({ status: 'fail', summary: 'из клона' }),
      ],
    ]);
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)[0]).toBe('resolve#1:failed');
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'fail',
      summary: 'из клона',
    });
  });

  it('отчёт прошлого шага не наследуется: шаг его не трогал → статус по exit-коду', async () => {
    const { deps, store, pi } = makeDeps();
    const { root } = await withWorkspace(
      JSON.stringify({ status: 'fail', summary: 'отчёт прошлого шага' }),
    );
    deps.workspaceRoot = root;
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success']);
    expect(JSON.parse(store.outputs[0].report)).toEqual({
      status: 'pass',
      summary: 'resolve ok',
    });
  });
});

describe('runIteration — цикл фидбека', () => {
  it('review fail → откат на resolve#2 → review#2 success → completed', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(blockingFail('review'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:success',
      'review#1:failed',
      'resolve#2:success',
      'review#2:success',
    ]);
  });

  it('review blocked → в разработку (retry_resolve), не к пользователю', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(blockedWithCritical('review'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:success',
      'review#1:failed',
      'resolve#2:success',
      'review#2:success',
    ]);
  });

  it('test blocked → в разработку (retry_resolve), не к пользователю', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(blockedWithCritical('test'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('test'));

    const result = await runIteration(deps, makeInput(['resolve', 'test']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:success',
      'test#1:failed',
      'resolve#2:success',
      'test#2:success',
    ]);
  });

  it('needs_input парк эмитит question-событие с summary блокера', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue({
      step: 'refine',
      exitCode: 0,
      report: { status: StepReportStatus.blocked, summary: 'нужно решение по доступу' },
      stdout: '',
      stderr: '',
    });

    const result = await runIteration(deps, makeInput(['refine']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: true });
    const events = [...store.persistedEvents.values()].flat();
    const question = events.find((event) => event.type === 'question');
    expect(question).toBeDefined();
    expect(question?.message).toContain('нужно решение по доступу');
  });

  it('resume: стартует с resumeFromStep и несёт resumeFeedback в промпт', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));
    const input: RunIterationInput = {
      ...makeInput(['refine', 'resolve', 'review']),
      resumeFromStep: 'resolve' as PipelineStep,
      resumeFeedback: 'ответ пользователя про доступ',
      resumePlan: 'план из plan.md',
    };

    const result = await runIteration(deps, input);

    expect(result.iterationStatus).toBe('completed');
    expect(trace(store)).toEqual(['resolve#1:success', 'review#1:success']);
    expect(pi.calls[0].prompt).toContain('ответ пользователя про доступ');
  });

  it('review fail только с minor/low → advance к test, второй resolve не создаётся', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(minorOnlyFail('review'));
    pi.enqueue(pass('test'));

    const result = await runIteration(
      deps,
      makeInput(['resolve', 'review', 'test']),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:success',
      'review#1:failed',
      'test#1:success',
    ]);
  });

  it('review fail без findings (молчаливый) → безопасная сторона: в разработку', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(fail('review'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:success',
      'review#1:failed',
      'resolve#2:success',
      'review#2:success',
    ]);
  });

  it('fail → в feedback уходят все находки раунда, а не только summary', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue({
      step: 'review',
      exitCode: 1,
      report: {
        status: StepReportStatus.fail,
        summary: 'README counts are stale',
        findings: [
          {
            severity: 'major',
            title: 'count drift',
            detail: 'README.md:12 — three groups, not two',
          },
          { severity: 'minor', description: 'wrong anchor in GLOSSARY.md' },
        ],
      },
      stdout: '',
      stderr: '',
    });
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    await runIteration(deps, makeInput(['resolve', 'review']));

    const retryPrompt = pi.calls[2].prompt;
    expect(retryPrompt).toContain('Previous review attempt FAILED.');
    expect(retryPrompt).toContain('README counts are stale');
    expect(retryPrompt).toContain(
      '[major] count drift — README.md:12 — three groups, not two',
    );
    expect(retryPrompt).toContain('- [minor] wrong anchor in GLOSSARY.md');
  });

  it('второй раунд test знает номер попытки из движка', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(blockingFail('test'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('test'));

    await runIteration(deps, makeInput(['resolve', 'test']));

    expect(pi.calls[3].prompt).toContain(
      `verification attempt 2 of ${MAX_PIPELINE_ATTEMPTS}`,
    );
  });

  it('review исчерпывает MAX_PIPELINE_ATTEMPTS попыток → terminal failed, не паркует', async () => {
    const { deps, store, pi } = makeDeps();
    for (let attempt = 1; attempt <= MAX_PIPELINE_ATTEMPTS; attempt += 1) {
      pi.enqueue(pass('resolve'));
      pi.enqueue(blockingFail('review'));
    }

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual(
      Array.from({ length: MAX_PIPELINE_ATTEMPTS }, (_, i) => i + 1).flatMap(
        (n) => [`resolve#${n}:success`, `review#${n}:failed`],
      ),
    );
    expect(pi.calls).toHaveLength(MAX_PIPELINE_ATTEMPTS * 2);
  });

  it('model пробрасывается в pi.run вместе с cwd воркспейса', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve'], 'gpt-5'));

    expect(pi.calls).toHaveLength(1);
    expect(pi.calls[0].options?.model).toBe('gpt-5');
    expect(pi.calls[0].options?.cwd).toBe('/workspaces/issue-1');
  });
});

describe('runIteration — abort', () => {
  it('abort-результат → шаг aborted, итерация cancelled, без retry и следующих шагов', async () => {
    const { deps, store, pi, sse } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(aborted('review'));

    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'cancelled', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success', 'review#1:aborted']);
    expect(pi.calls).toHaveLength(2);
    expect(store.outputs).toHaveLength(2);
    expect(
      events
        .filter((event) => event.type === 'step_status')
        .map((event) => event.data),
    ).toContain('aborted');
  });
});

describe('runIteration — per-step модели', () => {
  it('step_models[step] переопределяет общий model только для своего шага', async () => {
    const { deps, pi, sse } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));

    await runIteration(deps, {
      ...makeInput(['resolve', 'review'], 'fallback-model'),
      step_models: { review: 'review-model' },
    });

    expect(pi.calls.map((call) => call.options?.model)).toEqual([
      'fallback-model',
      'review-model',
    ]);

    const runningPayloads = events
      .filter((event) => event.type === 'step_status')
      .map((event) => event.data)
      .filter((data) => data.startsWith('{'))
      .map(
        (data) =>
          JSON.parse(data) as {
            status: string;
            step: string;
            model: string | null;
          },
      )
      .filter((payload) => payload.status === 'running');
    expect(runningPayloads).toEqual([
      { status: 'running', step: 'resolve', model: 'fallback-model' },
      { status: 'running', step: 'review', model: 'review-model' },
    ]);
  });

  it('шаг без step_models берёт общий model (фолбек таска)', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve'], 'fallback-model'));

    expect(pi.calls[0].options?.model).toBe('fallback-model');
  });

  it('без step_models и без model → model undefined (дефолт pi)', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(pi.calls[0].options?.model).toBeUndefined();
  });
});

describe('runIteration — уровни размышления', () => {
  it('step_thinking_levels[step] переопределяет общий thinking_level', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));

    await runIteration(deps, {
      ...makeInput(['resolve', 'review']),
      thinking_level: 'medium',
      step_thinking_levels: { review: 'high' },
    });

    expect(pi.calls.map((call) => call.options?.thinkingLevel)).toEqual([
      'medium',
      'high',
    ]);
  });

  it('шаг без step_thinking_levels берёт общий thinking_level', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, {
      ...makeInput(['resolve']),
      thinking_level: 'low',
    });

    expect(pi.calls[0].options?.thinkingLevel).toBe('low');
  });

  it('без step_thinking_levels и без thinking_level → undefined (дефолт pi)', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    await runIteration(deps, makeInput(['resolve']));

    expect(pi.calls[0].options?.thinkingLevel).toBeUndefined();
  });
});

describe('runIteration — без репозиториев', () => {
  const emptyReposInput = (steps: PipelineStep[]): RunIterationInput => ({
    ...makeInput(steps),
    repositories: [],
    preparedRepoWorkspaces: [],
  });

  it('prepare НЕ вызывается, пайплайн исполняется в cwd задачи', async () => {
    const { deps, git, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, emptyReposInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.prepares).toEqual([]);
    expect(pi.calls).toHaveLength(1);
    expect(pi.calls[0].options?.cwd).toBe('/workspaces/issue-1');
  });

  it('pr при пустых репо: pi отработал, но commit/push/MR НЕ вызваны', async () => {
    const { deps, git, mr, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const result = await runIteration(deps, emptyReposInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.prepares).toEqual([]);
    expect(git.commits).toEqual([]);
    expect(mr.calls).toEqual([]);
  });
});

describe('runIteration — pr-шаг (git commit/push + MR)', () => {
  const repos = [
    {
      id: 'repo-row-1',
      repository_url: 'https://github.com/acme/app.git',
      base_branch: 'main',
      create_mr: true,
    },
    {
      id: 'repo-row-2',
      repository_url: 'git@gitlab.example.com:team/lib.git',
      base_branch: 'develop',
      create_mr: true,
    },
  ];

  const makePrInput = (
    steps: PipelineStep[],
    mrToken = 'dummy-token',
    repositories = repos,
  ): RunIterationInput => ({
    issue: { id: 'issue-1', title: 'Fix bug', pipelineSteps: steps },
    iteration: {
      id: 'iter-1',
      issue_id: 'issue-1',
      number: 1,
      context: 'context text',
      review_context: '',
      is_review_need: false,
      steps,
      status: TaskStatus.running,
      created_at: NOW,
      updated_at: NOW,
    } satisfies Iteration,
    repositories,
    preparedRepoWorkspaces: repositories.map((repo) => ({
      repoUrl: repo.repository_url,
      path: `/workspaces/issue-1/${repo.repository_url
        .replace(/\/+$/, '')
        .replace(/\.git$/, '')
        .split(/[\\/]/)
        .pop()}`,
      branch: repo.base_branch,
    })),
    mrToken,
  });

  it('#4: ветка задачи отлична от целевой (default_branch) → pr переиспользует её', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));
    const existingBranch = 'feature/kos-55424-existing';
    const repositories = [
      {
        id: 'repo-row-1',
        repository_url: 'https://github.com/acme/app.git',
        base_branch: existingBranch,
        default_branch: 'master',
        create_mr: true,
      },
    ];
    const base = makePrInput(['resolve', 'pr'], 'dummy-token', repositories);
    const input = {
      ...base,
      preparedRepoWorkspaces: (base.preparedRepoWorkspaces ?? []).map((w) => ({
        ...w,
        branch: existingBranch,
      })),
    };

    const result = await runIteration(deps, input);

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits).toHaveLength(1);
    expect(git.commits[0].branchName).toBe(existingBranch);
    expect(git.commits[0].squashBase).toBe('origin/master');
    expect(mr.calls[0].headBranch).toBe(existingBranch);
    expect(mr.calls[0].baseBranch).toBe('master');
    expect(mr.calls[0].headBranch).not.toBe(mr.calls[0].baseBranch);
  });

  it('D: workspace.branch == base (оба feature/) → pr выводит новую ветку, head≠base', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));
    const baseFeature = 'feature/kos-55424-existing';
    const repositories = [
      {
        id: 'repo-row-1',
        repository_url: 'https://github.com/acme/app.git',
        base_branch: baseFeature,
        create_mr: true,
      },
    ];

    const result = await runIteration(
      deps,
      makePrInput(['resolve', 'pr'], 'dummy-token', repositories),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits).toHaveLength(1);
    const newBranch = featureBranchName('Fix bug', 'issue-1');
    expect(git.commits[0].branchName).toBe(newBranch);
    expect(git.commits[0].branchName).not.toBe(baseFeature);
    expect(mr.calls[0].headBranch).toBe(newBranch);
    expect(mr.calls[0].baseBranch).toBe(baseFeature);
    expect(mr.calls[0].headBranch).not.toBe(mr.calls[0].baseBranch);
  });

  it('resolve+pr success → completed; commit/push и MR по каждому репо', async () => {
    const { deps, pi, git, mr, sse } = makeDeps();
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });

    expect(git.commits).toHaveLength(2);
    const featureBranches = git.commits.map((commit) => commit.branchName);
    for (const branch of featureBranches) {
      expect(branch).toMatch(/^feature\//);
    }
    expect(featureBranches).not.toContain('main');
    expect(featureBranches).not.toContain('develop');
    for (const commit of git.commits) {
      expect(commit.commitMessage).toBe('feat: Fix bug');
    }

    expect(mr.calls).toHaveLength(2);
    expect(mr.calls.map((call) => call.source)).toEqual(['github', 'gitlab']);
    expect(mr.calls.map((call) => call.baseBranch)).toEqual(['main', 'develop']);
    expect(mr.calls.map((call) => call.headBranch)).toEqual(featureBranches);
    for (const call of mr.calls) {
      expect(call.headBranch).not.toBe(call.baseBranch);
    }
    expect(mr.calls[0]).toMatchObject({
      repositoryUrl: 'https://github.com/acme/app.git',
      title: 'Fix bug',
      description: 'pr ok',
      token: 'dummy-token',
    });

    const systemData = events
      .filter((event) => event.type === 'log' && event.stream === 'system')
      .map((event) => event.data);
    expect(systemData).toEqual(
      featureBranches.map((branch) => `committed ${branch}`),
    );

    const mrData = events
      .filter((event) => event.type === 'log' && event.stream === 'mr')
      .map((event) => event.data);
    expect(mrData).toHaveLength(2);
    for (const url of mrData) {
      expect(
        url.includes('merge_requests') || url.includes('/pull/'),
      ).toBe(true);
      expect(url.startsWith('mr:')).toBe(false);
    }
  });

  it('branch protection: push в feature-ветку, MR head≠base (base не пушится)', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits).toHaveLength(2);
    for (const commit of git.commits) {
      expect(commit.branchName).toMatch(/^feature\//);
      expect(commit.branchName).not.toMatch(/^(main|develop)$/);
      expect(commit.squashBase).toMatch(/^origin\/(main|develop)$/);
    }
    for (const call of mr.calls) {
      expect(call.headBranch).toMatch(/^feature\//);
      expect(call.baseBranch).toMatch(/^(main|develop)$/);
      expect(call.headBranch).not.toBe(call.baseBranch);
    }
  });

  it('create_mr:false у всех репо → pr success, commit/push и MR НЕ вызваны', async () => {
    const { deps, pi, git, mr, store } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const repositories = repos.map((repo) => ({ ...repo, create_mr: false }));
    const result = await runIteration(
      deps,
      makePrInput(['resolve', 'pr'], 'dummy-token', repositories),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.prepares).toEqual([]);
    expect(git.commits).toEqual([]);
    expect(mr.calls).toEqual([]);

    const prRun = store.runs.find((run) => run.step === 'pr');
    const prOutput = store.outputs.find(
      (output) => output.step_run_id === prRun?.id,
    );
    expect(prRun?.status).toBe('success');
    expect(
      prOutput?.notices.some(
        (notice) => notice.level === 'warning',
      ),
    ).toBe(true);
  });

  it('per-repo create_mr: MR только для помеченных репозиториев', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const repositories = [
      { ...repos[0], create_mr: false },
      { ...repos[1], create_mr: true },
    ];
    const result = await runIteration(
      deps,
      makePrInput(['resolve', 'pr'], 'dummy-token', repositories),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits).toHaveLength(1);
    expect(mr.calls).toHaveLength(1);
    expect(mr.calls[0].repositoryUrl).toBe(
      'git@gitlab.example.com:team/lib.git',
    );
  });

  it('createMr падает → итерация failed, шаг pr failed и причина видна', async () => {
    const { deps, pi, git, mr, sse, store } = makeDeps();
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));
    mr.failNextWith(new Error('mr api 403'));

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(git.commits).toHaveLength(1);
    expect(mr.calls).toEqual([]);

    const prRun = store.runs.find((run) => run.step === 'pr');
    expect(prRun?.status).toBe('failed');
    const prOutput = store.outputs.find(
      (output) => output.step_run_id === prRun?.id,
    );
    const persisted = parseStepReport(prOutput?.report ?? '');
    expect(persisted?.pr_error).toBeDefined();
    expect(persisted?.pr_error).toContain('MR');
    expect(persisted?.pr_error).toContain('mr api 403');
    expect(
      prOutput?.notices.some(
        (notice) =>
          notice.level === 'error' &&
          notice.message.includes('mr api 403'),
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === 'step_status' &&
          event.stepRunId === prRun?.id &&
          event.data === 'failed',
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === 'step_event' &&
          event.data.includes('mr api 403'),
      ),
    ).toBe(true);
  });

  it('commitAndPush падает → итерация failed, шаг pr failed с причиной', async () => {
    const { deps, pi, git, mr, store } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));
    git.failNextWith(new Error('git push rejected'));

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(git.commits).toEqual([]);
    expect(mr.calls).toEqual([]);

    const prRun = store.runs.find((run) => run.step === 'pr');
    expect(prRun?.status).toBe('failed');
    const persisted = parseStepReport(
      store.outputs.find((output) => output.step_run_id === prRun?.id)
        ?.report ?? '',
    );
    expect(persisted?.pr_error).toContain('commit/push');
    expect(persisted?.pr_error).toContain('git push rejected');
  });

  it('неизвестный git-хост при публикации → шаг pr failed, причина «unknown git host»', async () => {
    const { deps, pi, git, mr, store } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));
    const repositories = [
      {
        id: 'repo-row-1',
        repository_url: 'https://unknown.example.org/team/app.git',
        base_branch: 'main',
        create_mr: true,
      },
    ];

    const result = await runIteration(
      deps,
      makePrInput(['resolve', 'pr'], 'dummy-token', repositories),
    );

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(git.commits).toHaveLength(0);
    expect(mr.calls).toEqual([]);
    const prRun = store.runs.find((run) => run.step === 'pr');
    expect(prRun?.status).toBe('failed');
    const persisted = parseStepReport(
      store.outputs.find((output) => output.step_run_id === prRun?.id)
        ?.report ?? '',
    );
    expect(persisted?.pr_error).toContain('unknown git host');
  });

  it('pr fail → failed; commitAndPush и createMr НЕ вызывались', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(fail('pr'));

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(git.commits).toEqual([]);
    expect(mr.calls).toEqual([]);
  });

  it('без pr в шагах → commitAndPush и createMr НЕ вызывались', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makePrInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits).toEqual([]);
    expect(mr.calls).toEqual([]);
  });

  it('только pr в шагах → один агент, публикация, completed (MR без перезапуска resolve)', async () => {
    const { deps, pi, git, mr, store } = makeDeps();
    pi.enqueue(pass('pr'));

    const result = await runIteration(
      deps,
      makePrInput(['pr'], 'dummy-token', [repos[0]]),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['pr#1:success']);
    expect(pi.calls).toHaveLength(1);
    expect(git.commits).toHaveLength(1);
    expect(mr.calls).toHaveLength(1);
  });

  it('только pr и он упал → iteration failed, ветка/MR не трогались', async () => {
    const { deps, pi, git, mr, store } = makeDeps();
    pi.enqueue(fail('pr'));

    const result = await runIteration(
      deps,
      makePrInput(['pr'], 'dummy-token', [repos[0]]),
    );

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual(['pr#1:failed']);
    expect(git.commits).toEqual([]);
    expect(mr.calls).toEqual([]);
  });

  it('refine + pr без resolve: планирование → публикация, resolve не запускался', async () => {
    const { deps, pi, store } = makeDeps();
    pi.enqueue(pass('refine'));
    pi.enqueue(pass('pr'));

    const result = await runIteration(deps, makePrInput(['refine', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['refine#1:success', 'pr#1:success']);
  });

  it('review без resolve упал → iteration failed (откатывать некуда, resolve в шагах нет)', async () => {
    const { deps, pi, store } = makeDeps();
    pi.enqueue(fail('review'));

    const result = await runIteration(deps, makePrInput(['review', 'pr']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual(['review#1:failed']);
  });

  it('resolve + review + test + pr (полный набор) → канонический порядок и completed', async () => {
    const { deps, pi, store } = makeDeps();
    (['resolve', 'review', 'test', 'pr'] as PipelineStep[]).forEach((step) =>
      pi.enqueue(pass(step)),
    );

    const result = await runIteration(
      deps,
      makePrInput(['resolve', 'review', 'test', 'pr']),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'resolve#1:success',
      'review#1:success',
      'test#1:success',
      'pr#1:success',
    ]);
  });

  it('уже есть открытый MR из той же ветки → push обновляет его, createMr НЕ вызывается', async () => {
    const { deps, pi, git, mr, sse } = makeDeps();
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const existingGhUrl = 'https://github.com/acme/app/pull/42';
    const existingGlUrl =
      'https://gitlab.example.com/team/lib/-/merge_requests/7';
    const branch = featureBranchName('Fix bug', 'issue-1');
    mr.openMrs = [
      {
        repositoryUrl: 'https://github.com/acme/app.git',
        headBranch: branch,
        baseBranch: 'main',
        mrUrl: existingGhUrl,
      },
      {
        repositoryUrl: 'git@gitlab.example.com:team/lib.git',
        headBranch: branch,
        baseBranch: 'develop',
        mrUrl: existingGlUrl,
      },
    ];

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits.length).toBeGreaterThanOrEqual(1);
    expect(mr.calls).toHaveLength(0);

    expect(mr.updateCalls.map((call) => call.mrId)).toEqual([
      existingGhUrl,
      existingGlUrl,
    ]);
    expect(mr.updateCalls[0]).toMatchObject({
      repositoryUrl: 'https://github.com/acme/app.git',
      source: 'github',
      title: 'Fix bug',
      description: 'pr ok',
    });

    const mrEvents = events.filter(
      (event) => event.type === 'log' && event.stream === 'mr',
    );
    expect(mrEvents.map((event) => event.data)).toEqual([
      `заголовок и описание MR обновлены — ${existingGhUrl}`,
      existingGhUrl,
      `заголовок и описание MR обновлены — ${existingGlUrl}`,
      existingGlUrl,
    ]);

    const systemEvents = events
      .filter(
        (event) => event.type === 'log' && event.stream === 'system',
      )
      .map((event) => event.data);
    expect(
      systemEvents.some((data) => data.includes('MR уже существует')),
    ).toBe(true);
  });

  it('код-шаг принёс title+description → pr-агент всё равно пишет текст сам', async () => {
    const { deps, pi, mr } = makeDeps();
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: {
        status: StepReportStatus.pass,
        summary: 'resolve ok',
        title: 'stale per-iteration title',
        description: 'describes only this iteration',
      },
      stdout: '',
      stderr: '',
    });
    pi.enqueue({
      step: 'pr',
      exitCode: 0,
      report: {
        status: StepReportStatus.pass,
        summary: 'pr ok',
        title: 'KOS-1: whole task, all iterations',
        description: '## Summary\nfull payload\n',
      },
      stdout: '',
      stderr: '',
    });

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(pi.calls).toHaveLength(2);
    expect(mr.calls).toHaveLength(2);
    expect(mr.calls[0]).toMatchObject({
      title: 'KOS-1: whole task, all iterations',
      description: '## Summary\nfull payload\n',
    });
  });

  it('updateMr падает → MR остаётся открытым, прогон не роняется, текст в отчёте', async () => {
    const { deps, pi, git, mr, sse } = makeDeps();
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));
    const branch = featureBranchName('Fix bug', 'issue-1');
    mr.openMrs = [
      {
        repositoryUrl: 'https://github.com/acme/app.git',
        headBranch: branch,
        baseBranch: 'main',
        mrUrl: 'https://github.com/acme/app/pull/42',
      },
    ];
    mr.failNextUpdateWith(new Error('gitlab mr update failed: 403'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const result = await runIteration(deps, makePrInput(['resolve', 'pr']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(git.commits).toHaveLength(2);
    expect(mr.updateCalls).toHaveLength(1);
    expect(mr.calls).toHaveLength(1);
    expect(mr.calls[0].repositoryUrl).toBe('git@gitlab.example.com:team/lib.git');
    expect(
      events
        .filter((event) => event.type === 'log' && event.stream === 'mr')
        .map((event) => event.data)
        .some((data) => data.includes('текст обновить не удалось')),
    ).toBe(true);
  });

  it('второй прогон pr: push в ту же ветку с squashBase → force-push, findOpenMr находит существующий MR, updateMr обновляет описание', async () => {
    const { deps, pi, git, mr } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('pr'));

    const branch = featureBranchName('Fix bug', 'issue-1');
    const existingUrl = 'https://github.com/acme/app/pull/42';
    mr.openMrs = [
      {
        repositoryUrl: 'https://github.com/acme/app.git',
        headBranch: branch,
        baseBranch: 'main',
        mrUrl: existingUrl,
      },
    ];

    const singleRepo = [
      {
        id: 'repo-row-1',
        repository_url: 'https://github.com/acme/app.git',
        base_branch: 'main',
        create_mr: true,
      },
    ];
    const result = await runIteration(deps, {
      issue: { id: 'issue-1', title: 'Fix bug', pipelineSteps: ['resolve', 'pr'] },
      iteration: {
        id: 'iter-1',
        issue_id: 'issue-1',
        number: 1,
        context: 'context text',
        review_context: '',
        is_review_need: false,
        steps: ['resolve', 'pr'],
        status: TaskStatus.running,
        created_at: NOW,
        updated_at: NOW,
      },
      repositories: singleRepo,
      preparedRepoWorkspaces: singleRepo.map((repo) => ({
        repoUrl: repo.repository_url,
        path: '/workspaces/issue-1/app',
        branch: repo.base_branch,
      })),
      mrToken: 'dummy-token',
    });

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });

    expect(git.commits.length).toBeGreaterThanOrEqual(1);
    for (const commit of git.commits) {
      expect(commit.squashBase).toBeDefined();
      expect(commit.squashBase).toMatch(/^origin\//);
    }

    expect(mr.calls).toHaveLength(0);
    expect(mr.updateCalls).toHaveLength(1);
    expect(mr.updateCalls[0]).toMatchObject({
      mrId: existingUrl,
      title: 'Fix bug',
      description: 'pr ok',
    });
  });
});

describe('runIteration — resolve как комната (multi-agent)', () => {
  const refineWith = (execution: ExecutionPlan): StepExecutionResult => ({
    step: 'refine',
    exitCode: 0,
    report: { status: StepReportStatus.pass, summary: 'plan', execution },
    stdout: '',
    stderr: '',
  });

  const wavePlan = (
    executors: number,
    decomposition: string[],
  ): ExecutionPlan => ({
    mode: ExecutionMode.stages,
    stages: [
      {
        index: 1,
        name: 'Волна',
        task: 'весь объём',
        executors,
        decomposition,
      },
    ],
  });

  const resolveWith = (summary: string): StepExecutionResult => ({
    step: 'resolve',
    exitCode: 0,
    report: { status: StepReportStatus.pass, summary },
    stdout: `${summary} out`,
    stderr: '',
  });

  it('refine волна (один этап, 2 исполнителя) → 2 исполнителя + финальный lead', async () => {
    const { deps, store, pi, sse, control } = makeDeps();
    const events: SSEEvent[] = [];
    sse.subscribe('iter-1', (event) => events.push(event));
    pi.enqueue(refineWith(wavePlan(2, ['a', 'b'])));
    pi.enqueue(resolveWith('worker0'));
    pi.enqueue(resolveWith('worker1'));
    pi.enqueue(resolveWith('coordinator'));

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['refine#1:success', 'resolve#1:success']);

    expect(pi.calls).toHaveLength(4);
    const resolveRunId = store.runs[1].id;
    expect(pi.calls[1].options?.stepRunId).toBe(`run.${resolveRunId}.s1.w0`);
    expect(pi.calls[2].options?.stepRunId).toBe(`run.${resolveRunId}.s1.w1`);
    expect(pi.calls[3].options?.stepRunId).toBe(resolveRunId);

    expect(JSON.parse(store.outputs[1].report)).toMatchObject({
      status: 'pass',
      summary: 'coordinator',
    });

    expect(pi.calls[1].prompt).toContain('Sub-task 1 of 2: a');
    expect(pi.calls[2].prompt).toContain('Sub-task 2 of 2: b');
    expect(pi.calls[1].prompt).toContain('NOT the lead');
    expect(pi.calls[1].prompt).toContain('Task brief');

    expect(pi.calls[3].prompt).toContain('LEAD');
    expect(pi.calls[3].prompt).toContain('worker0');
    expect(pi.calls[3].prompt).toContain('worker1');

    const systemData = events
      .filter((event) => event.type === 'log' && event.stream === 'system')
      .map((event) => event.data);
    expect(systemData).toContain('worker 1/2: a');
    expect(systemData).toContain('worker 2/2: b');

    expect(control.listAgents('iter-1')).toEqual([
      {
        id: `run.${resolveRunId}.s1.w0`,
        role: 'worker',
        index: 1,
        label: 'Этап 1 · Исполнитель 1',
        stage: 1,
        stageName: 'Волна',
        status: 'running',
        startedAt: expect.any(String),
        endedAt: null,
        stats: null,
      },
      {
        id: `run.${resolveRunId}.s1.w1`,
        role: 'worker',
        index: 2,
        label: 'Этап 1 · Исполнитель 2',
        stage: 1,
        stageName: 'Волна',
        status: 'running',
        startedAt: expect.any(String),
        endedAt: null,
        stats: null,
      },
      {
        id: resolveRunId,
        role: 'coordinator',
        index: null,
        label: 'Координатор',
        stage: null,
        stageName: null,
        status: 'running',
        startedAt: expect.any(String),
        endedAt: null,
        stats: null,
      },
    ]);

    const tagged = events.filter(
      (event) => event.type === 'step_event' && event.agentId !== undefined,
    );
    const perAgent = new Map<string, number>();
    for (const event of tagged) {
      perAgent.set(event.agentId ?? '', (perAgent.get(event.agentId ?? '') ?? 0) + 1);
    }
    expect(perAgent.get(`run.${resolveRunId}.s1.w0`)).toBe(2);
    expect(perAgent.get(`run.${resolveRunId}.s1.w1`)).toBe(2);
    expect(perAgent.get(resolveRunId)).toBe(2);
    expect(tagged[0].stepRunId).toBe(resolveRunId);
    expect(tagged[0].agentId).toBe(`run.${resolveRunId}.s1.w0`);
    expect(JSON.parse(tagged[0].data)).toMatchObject({
      type: 'tool_execution_start',
      toolName: 'bash',
    });
  });

  it('worker_count = 1: волна из 3 исполнителей отклоняется, refine перепланирует в stages', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(refineWith(wavePlan(3, ['a', 'b', 'c'])));
    pi.enqueue(
      refineWith({
        mode: ExecutionMode.stages,
        stages: [
          { index: 1, task: 'one', executors: 1 },
          { index: 2, task: 'two', executors: 1 },
        ],
      }),
    );
    pi.enqueue(resolveWith('stage1'));
    pi.enqueue(resolveWith('stage2'));
    pi.enqueue(resolveWith('final'));

    const input = makeInput(['refine', 'resolve']);
    const result = await runIteration(deps, {
      ...input,
      iteration: { ...input.iteration, worker_count: 1 },
    });

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:failed',
      'refine#2:success',
      'resolve#1:success',
    ]);
    expect(store.runs[0].feedback).toContain(
      'stage at position 1 of 1 declares 3 parallel executors',
    );
    expect(pi.calls).toHaveLength(5);
  });

  it('worker_count = 2: волна из 4 исполнителей отклоняется, refine перепланирует волну из 2', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(refineWith(wavePlan(4, ['a', 'b', 'c', 'd'])));
    pi.enqueue(refineWith(wavePlan(2, ['a', 'b'])));
    pi.enqueue(resolveWith('w1'));
    pi.enqueue(resolveWith('w2'));
    pi.enqueue(resolveWith('lead'));

    const input = makeInput(['refine', 'resolve']);
    const result = await runIteration(deps, {
      ...input,
      iteration: { ...input.iteration, worker_count: 2 },
    });

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:failed',
      'refine#2:success',
      'resolve#1:success',
    ]);
    expect(store.runs[0].feedback).toContain(
      'stage at position 1 of 1 declares 4 parallel executors',
    );
    expect(pi.calls).toHaveLength(5);
  });

  it('невалидный план тратит бюджет self-retry refine → итерация падает, resolve не стартует', async () => {
    const { deps, store, pi } = makeDeps();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      pi.enqueue(refineWith(wavePlan(2, ['a', 'b'])));
    }

    const input = makeInput(['refine', 'resolve']);
    const result = await runIteration(deps, {
      ...input,
      iteration: { ...input.iteration, worker_count: 1 },
    });

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:failed',
      'refine#2:failed',
      'refine#3:failed',
      'refine#4:failed',
    ]);
    expect(pi.calls).toHaveLength(4);
  });

  it('фидбек перепланирования называет настоящую причину отказа, а не выдуманную параллель', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(
      refineWith({
        mode: ExecutionMode.stages,
        stages: [
          { index: 1, name: 'Один', task: 'весь объём', executors: 1 },
        ],
      }),
    );
    pi.enqueue(refineWith(wavePlan(2, ['a', 'b'])));
    pi.enqueue(resolveWith('w1'));
    pi.enqueue(resolveWith('w2'));
    pi.enqueue(resolveWith('lead'));

    await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(pi.calls[1].prompt).toContain(
      'a plan with one stage and one executor is `single`',
    );
    expect(pi.calls[1].prompt).not.toContain('declares more parallel executors');
  });

  it('волна + aborted исполнитель → финальный lead НЕ стартует, итерация cancelled', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(refineWith(wavePlan(2, ['a', 'b'])));
    pi.enqueue({
      ...resolveWith('worker0'),
      exitCode: 1,
      report: { status: StepReportStatus.fail, summary: 'aborted' },
      aborted: true,
    });
    pi.enqueue(resolveWith('worker1'));

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'cancelled', needsInput: false });
    expect(pi.calls).toHaveLength(3);
    const resolveRunId = store.runs[1].id;
    expect(pi.calls[1].options?.stepRunId).toBe(`run.${resolveRunId}.s1.w0`);
    expect(pi.calls[2].options?.stepRunId).toBe(`run.${resolveRunId}.s1.w1`);
    expect(store.runs[1].status).toBe('aborted');
    expect(trace(store)).toEqual(['refine#1:success', 'resolve#1:aborted']);
  });

  it('refine single/без execution → resolve один pi-вызов', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('refine'));
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['refine#1:success', 'resolve#1:success']);
    expect(pi.calls).toHaveLength(2);
    expect(pi.calls[1].options?.stepRunId).toBe(store.runs[1].id);
    expect(pi.calls[1].prompt).not.toContain('NOT the lead');
  });

  it('refine execution single с исполнителями — план отклонён, refine перепланирует single', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(refineWith({ mode: ExecutionMode.single, executors: 4 }));
    pi.enqueue(refineWith({ mode: ExecutionMode.single }));
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(pi.calls).toHaveLength(3);
    expect(pi.calls[1].prompt).toContain(
      'mode single declares 4 executors — single means one executor, use mode stages for a wave',
    );
    expect(trace(store)).toEqual([
      'refine#1:failed',
      'refine#2:success',
      'resolve#1:success',
    ]);
  });

  it('невалидный план отклоняется, даже когда resolve в пайплайне нет', async () => {
    const { deps, store, pi } = makeDeps();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      pi.enqueue(refineWith(wavePlan(9, ['a', 'b'])));
    }

    const result = await runIteration(deps, makeInput(['refine']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(pi.calls).toHaveLength(4);
    expect(trace(store)).toEqual([
      'refine#1:failed',
      'refine#2:failed',
      'refine#3:failed',
      'refine#4:failed',
    ]);
  });

  it('refine stages(2) → этапы последовательно + финальный lead; отчёт = final', async () => {
    const { deps, store, pi, control } = makeDeps();
    pi.enqueue(
      refineWith({
        mode: ExecutionMode.stages,
        stages: [
          {
            index: 1,
            name: 'Сбор',
            task: 'собрать',
            executors: 2,
            decomposition: ['a', 'b'],
          },
          { index: 2, name: 'Починка', task: 'починить', executors: 1 },
        ],
      }),
    );
    pi.enqueue(resolveWith('s1w1'));
    pi.enqueue(resolveWith('s1w2'));
    pi.enqueue(resolveWith('s1coord'));
    pi.enqueue(resolveWith('s2'));
    pi.enqueue(resolveWith('final'));

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['refine#1:success', 'resolve#1:success']);

    const resolveRunId = store.runs[1].id;
    expect(pi.calls.slice(1).map((call) => call.options?.stepRunId)).toEqual([
      `run.${resolveRunId}.s1.w0`,
      `run.${resolveRunId}.s1.w1`,
      `run.${resolveRunId}.s1.lead`,
      `run.${resolveRunId}.s2.w0`,
      resolveRunId,
    ]);
    expect(JSON.parse(store.outputs[1].report)).toMatchObject({
      status: 'pass',
      summary: 'final',
    });
    expect(control.listAgents('iter-1').map((agent) => agent.stage)).toEqual([
      1, 1, 1, 2, null,
    ]);
  });

  it('steps без refine → resolve single, один вызов', async () => {
    const { deps, store, pi } = makeDeps();
    pi.enqueue(pass('resolve'));

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual(['resolve#1:success']);
    expect(pi.calls).toHaveLength(1);
  });
});

describe('runIteration — onIterationTerminal (A1–A5)', () => {
  const collect = (deps: WorkflowDeps): IterationTerminalOutcome[] => {
    const seen: IterationTerminalOutcome[] = [];
    deps.onIterationTerminal = (outcome) => seen.push(outcome);
    return seen;
  };

  it('A1: completed-итерация дёргает колбэк ровно один раз с iterationStatus=completed', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    const seen = collect(deps);

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      issueId: 'issue-1',
      issueTitle: 'Fix bug',
      iterationNumber: 1,
      iterationCount: 1,
      iterationStatus: 'completed',
    });
  });

  it('A2: resolve исчерпал self-retry → колбэк failed', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(fail('resolve'));
    pi.enqueue(fail('resolve'));
    pi.enqueue(fail('resolve'));
    pi.enqueue(fail('resolve'));
    const seen = collect(deps);

    const result = await runIteration(deps, makeInput(['resolve']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(seen).toHaveLength(1);
    expect(seen[0].iterationStatus).toBe('failed');
  });

  it('A3: abort (cancelled) → колбэк вызван с iterationStatus=failed', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(aborted('review'));
    const seen = collect(deps);

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'cancelled', needsInput: false });
    expect(seen).toHaveLength(1);
    expect(seen[0].iterationStatus).toBe('failed');
  });

  it('A4: review→resolve retry, бюджет исчерпан → terminal failed, колбэк один раз', async () => {
    const { deps, pi } = makeDeps();
    for (let attempt = 1; attempt <= MAX_PIPELINE_ATTEMPTS; attempt += 1) {
      pi.enqueue(pass('resolve'));
      pi.enqueue(blockingFail('review'));
    }
    const seen = collect(deps);

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'failed', needsInput: false });
    expect(seen).toHaveLength(1);
    expect(seen[0].iterationStatus).toBe('failed');
  });

  it('A5: retry→успех не дёргает колбэк дважды — ровно один completed', async () => {
    const { deps, pi } = makeDeps();
    pi.enqueue(pass('resolve'));
    pi.enqueue(blockingFail('review'));
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('review'));
    const seen = collect(deps);

    const result = await runIteration(deps, makeInput(['resolve', 'review']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(seen).toHaveLength(1);
    expect(seen[0].iterationStatus).toBe('completed');
  });
});