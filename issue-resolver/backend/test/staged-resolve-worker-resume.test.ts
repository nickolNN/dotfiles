import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ExecutionPlan,
  Iteration,
  PipelineStep,
  SessionEvent,
  SessionStats,
  StepExecutionResult,
  StepOutput,
  StepRun,
} from '@issue-resolver/shared';
import {
  ExecutionMode,
  StepReportStatus,
  StepRunStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import type {
  RunIterationInput,
  StepRunStore,
  WorkflowDeps,
} from '../src/workflow/engine';
import { runIteration } from '../src/workflow/engine';
import {
  runStagedResolve,
  type StagedResolveInput,
  type StagedResolveOptions,
} from '../src/workflow/staged-resolve';

const NOW = '2026-01-01T00:00:00.000Z';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop() as string, { recursive: true, force: true });
  }
});

const workspaceDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const writeWorkerOutcome = (
  dir: string,
  worker: number,
  status: string,
  summary: string,
): void =>
  writeFileSync(
    join(dir, `.issue-stage-1-worker-${worker}.json`),
    JSON.stringify({ status, summary }),
    'utf8',
  );

const wave: ExecutionPlan = {
  mode: ExecutionMode.stages,
  stages: [
    {
      index: 1,
      name: 'Волна',
      task: 'сделать',
      executors: 2,
      decomposition: ['a', 'b'],
    },
  ],
};

const stagedInput = (): StagedResolveInput => ({
  containerName: 'issue-resolver-issue-1',
  execution: wave,
  issueTitle: 'Fix bug',
  description: 'desc',
  jiraText: null,
  context: 'ctx',
  feedback: null,
  refinedPlan: 'plan',
  repoPaths: ['/workspaces/issue-1/app'],
  desiredResult: 'md',
  previousOutcome: null,
  attachmentPaths: [],
});

const stagedOptions = (dir: string): StagedResolveOptions => ({
  stepRunId: 'run-1',
  iterationId: 'iter-1',
  issueId: 'issue-1',
  hostWorkspaceDir: dir,
});

const pass = (step: PipelineStep, summary: string): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary },
  stdout: '',
  stderr: '',
});

const fail = (step: PipelineStep, summary: string): StepExecutionResult => ({
  step,
  exitCode: 1,
  report: { status: StepReportStatus.fail, summary },
  stdout: '',
  stderr: `${summary} err`,
});

describe('runStagedResolve — per-worker resume волны', () => {
  it('self-retry: воркер 1 pass в файле, воркер 2 fail → перезапускается только воркер 2', async () => {
    const dir = workspaceDir('ir-worker-resume-');
    writeWorkerOutcome(dir, 1, 'pass', 'w1 готов');
    writeWorkerOutcome(dir, 2, 'fail', 'w2 сломан');

    const pi = new FakePiRunner();
    pi.enqueue(pass('resolve', 'w2 повтор'));
    pi.enqueue(pass('resolve', 'final'));

    await runStagedResolve(pi, stagedInput(), {
      ...stagedOptions(dir),
      resumeWorkers: true,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w1',
      'run-1',
    ]);
    expect(pi.calls[1].prompt).toContain('w1 готов');
    expect(pi.calls[1].prompt).toContain('w2 повтор');
  });

  it('self-retry: файла воркера 2 нет → он перезапускается, воркер 1 пропускается', async () => {
    const dir = workspaceDir('ir-worker-resume-missing-');
    writeWorkerOutcome(dir, 1, 'pass', 'w1 готов');

    const pi = new FakePiRunner();
    pi.enqueue(pass('resolve', 'w2 повтор'));
    pi.enqueue(pass('resolve', 'final'));

    await runStagedResolve(pi, stagedInput(), {
      ...stagedOptions(dir),
      resumeWorkers: true,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w1',
      'run-1',
    ]);
  });

  it('self-retry: испорченный файл воркера → воркер перезапускается', async () => {
    const dir = workspaceDir('ir-worker-resume-bad-');
    writeWorkerOutcome(dir, 1, 'pass', 'w1 готов');
    writeFileSync(join(dir, '.issue-stage-1-worker-2.json'), '{ not json', 'utf8');

    const pi = new FakePiRunner();
    pi.enqueue(pass('resolve', 'w2 повтор'));
    pi.enqueue(pass('resolve', 'final'));

    await runStagedResolve(pi, stagedInput(), {
      ...stagedOptions(dir),
      resumeWorkers: true,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w1',
      'run-1',
    ]);
  });

  it('self-retry: оба воркера pass → запускается только финальный lead', async () => {
    const dir = workspaceDir('ir-worker-resume-all-');
    writeWorkerOutcome(dir, 1, 'pass', 'w1 готов');
    writeWorkerOutcome(dir, 2, 'pass', 'w2 готов');

    const pi = new FakePiRunner();
    pi.enqueue(pass('resolve', 'final'));

    await runStagedResolve(pi, stagedInput(), {
      ...stagedOptions(dir),
      resumeWorkers: true,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual(['run-1']);
    expect(pi.calls[0].prompt).toContain('w1 готов');
    expect(pi.calls[0].prompt).toContain('w2 готов');
  });

  it.each([false, undefined])(
    'feedback-driven (resumeWorkers=%s): оба воркера перезапускаются despite pass-файлов',
    async (resumeWorkers) => {
      const dir = workspaceDir('ir-worker-resume-feedback-');
      writeWorkerOutcome(dir, 1, 'pass', 'w1 старое');
      writeWorkerOutcome(dir, 2, 'pass', 'w2 старое');

      const pi = new FakePiRunner();
      pi.enqueue(pass('resolve', 'w1 заново'));
      pi.enqueue(pass('resolve', 'w2 заново'));
      pi.enqueue(pass('resolve', 'final'));

      await runStagedResolve(pi, stagedInput(), {
        ...stagedOptions(dir),
        ...(resumeWorkers === undefined ? {} : { resumeWorkers }),
      });

      expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
        'run.run-1.s1.w0',
        'run.run-1.s1.w1',
        'run-1',
      ]);
      expect(pi.calls[2].prompt).toContain('w1 заново');
      expect(pi.calls[2].prompt).toContain('w2 заново');
      expect(pi.calls[2].prompt).not.toContain('w1 старое');
    },
  );
});

class InMemoryStepRunStore implements StepRunStore {
  readonly runs: StepRun[] = [];
  readonly outputs: StepOutput[] = [];
  private seq = 0;

  async appendStepRunEvent(): Promise<void> {}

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
    return run;
  }

  async createStepOutput(input: {
    stepRunId: string;
    report: string;
    screenshotsDir?: string;
    stdout?: string;
    stderr?: string;
    events?: SessionEvent[];
    stats?: SessionStats | null;
  }): Promise<StepOutput> {
    const output: StepOutput = {
      id: `out-${++this.seq}`,
      step_run_id: input.stepRunId,
      report: input.report,
      screenshots_dir: input.screenshotsDir ?? null,
      stdout: input.stdout ?? '',
      stderr: input.stderr ?? '',
      events: input.events ?? [],
      stats: input.stats ?? null,
      created_at: NOW,
      updated_at: NOW,
    };
    this.outputs.push(output);
    return output;
  }
}

const makeDeps = () => {
  const pi = new FakePiRunner();
  const store = new InMemoryStepRunStore();
  const deps: WorkflowDeps = {
    container: new FakeContainerController(),
    git: new FakeGitService(),
    pi,
    sse: new InMemorySseHub(),
    store,
    mr: new FakeMrClient(),
    control: new InMemoryStepSessionRegistry(),
  };
  return { deps, pi, store };
};

const makeInput = (steps: PipelineStep[]): RunIterationInput => ({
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
  repositories: [
    {
      id: 'repo-row-1',
      repository_url: 'https://example.com/a.git',
      base_branch: 'main',
    },
  ],
  preparedRepoWorkspaces: [
    {
      repoUrl: 'https://example.com/a.git',
      path: '/workspaces/issue-1/a',
      branch: 'main',
    },
  ],
});

const withWorkspace = (): { root: string; dir: string } => {
  const root = workspaceDir('ir-worker-resume-engine-');
  const dir = join(root, 'issue-1');
  mkdirSync(dir, { recursive: true });
  return { root, dir };
};

const refineWithWave = (): StepExecutionResult => ({
  step: 'refine',
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: 'plan', execution: wave },
  stdout: '',
  stderr: '',
});

const trace = (store: InMemoryStepRunStore): string[] =>
  store.runs.map((run) => `${run.step}#${run.attempt}:${run.status}`);

describe('runIteration — resumeWorkers прокинут только на self-retry resolve', () => {
  it('failed self-retry: лид упал → на повторе пропускается успешный воркер', async () => {
    const { deps, pi, store } = makeDeps();
    const { root, dir } = withWorkspace();
    deps.workspaceRoot = root;
    writeWorkerOutcome(dir, 1, 'pass', 'w1 готов');
    writeWorkerOutcome(dir, 2, 'fail', 'w2 сломан');

    pi.enqueue(refineWithWave());
    pi.enqueue(pass('resolve', 'w1'));
    pi.enqueue(pass('resolve', 'w2'));
    pi.enqueue(fail('resolve', 'lead упал'));
    pi.enqueue(pass('resolve', 'w2 повтор'));
    pi.enqueue(pass('resolve', 'final'));

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:success',
      'resolve#1:failed',
      'resolve#2:success',
    ]);
    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      store.runs[0].id,
      `run.${store.runs[1].id}.s1.w0`,
      `run.${store.runs[1].id}.s1.w1`,
      store.runs[1].id,
      `run.${store.runs[2].id}.s1.w1`,
      store.runs[2].id,
    ]);
  });

  it('crash self-retry: воркер 2 упал с исключением → на повторе только он', async () => {
    const { deps, pi, store } = makeDeps();
    const { root, dir } = withWorkspace();
    deps.workspaceRoot = root;
    writeWorkerOutcome(dir, 1, 'pass', 'w1 готов');

    pi.enqueue(refineWithWave());
    pi.enqueue(pass('resolve', 'w1'));
    pi.enqueue(pass('resolve', 'w2'));
    pi.enqueue(pass('resolve', 'w2 повтор'));
    pi.enqueue(pass('resolve', 'final'));

    const run = pi.run.bind(pi);
    let calls = 0;
    pi.run = async (containerName, prompt, options) => {
      calls += 1;
      const result = await run(containerName, prompt, options);
      if (calls === 3) throw new Error('worker exploded');
      return result;
    };

    const result = await runIteration(deps, makeInput(['refine', 'resolve']));

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:success',
      'resolve#1:failed',
      'resolve#2:success',
    ]);
    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      store.runs[0].id,
      `run.${store.runs[1].id}.s1.w0`,
      `run.${store.runs[1].id}.s1.w1`,
      `run.${store.runs[2].id}.s1.w1`,
      store.runs[2].id,
    ]);
  });

  it('feedback-driven retry_resolve из review: оба воркера перезапускаются', async () => {
    const { deps, pi, store } = makeDeps();
    const { root, dir } = withWorkspace();
    deps.workspaceRoot = root;
    writeWorkerOutcome(dir, 1, 'pass', 'w1 старое');
    writeWorkerOutcome(dir, 2, 'pass', 'w2 старое');

    pi.enqueue(refineWithWave());
    pi.enqueue(pass('resolve', 'w1'));
    pi.enqueue(pass('resolve', 'w2'));
    pi.enqueue(pass('resolve', 'lead'));
    pi.enqueue({
      ...fail('review', 'review нашёл дефект'),
      report: {
        status: StepReportStatus.fail,
        summary: 'review нашёл дефект',
        findings: [{ severity: 'major', title: 'дефект' }],
      },
    });
    pi.enqueue(pass('resolve', 'w1 заново'));
    pi.enqueue(pass('resolve', 'w2 заново'));
    pi.enqueue(pass('resolve', 'lead заново'));
    pi.enqueue(pass('review', 'review ok'));

    const result = await runIteration(
      deps,
      makeInput(['refine', 'resolve', 'review']),
    );

    expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });
    expect(trace(store)).toEqual([
      'refine#1:success',
      'resolve#1:success',
      'review#1:failed',
      'resolve#2:success',
      'review#2:success',
    ]);
    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      store.runs[0].id,
      `run.${store.runs[1].id}.s1.w0`,
      `run.${store.runs[1].id}.s1.w1`,
      store.runs[1].id,
      store.runs[2].id,
      `run.${store.runs[3].id}.s1.w0`,
      `run.${store.runs[3].id}.s1.w1`,
      store.runs[3].id,
      store.runs[4].id,
    ]);
  });
});
