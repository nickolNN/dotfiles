import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  PipelineStep,
  SessionNoticeLevel,
  StepReportStatus,
  StepRunStatus,
  type Iteration,
  type SSEEvent,
  type StepExecutionResult,
  type StepOutput,
  type StepRun,
} from '@issue-resolver/shared';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { guardsDir, stepAgentEnv } from '../src/pi/rpc-spawn';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import type {
  RunIterationInput,
  StepRunStore,
  WorkflowDeps,
} from '../src/workflow/iteration/contracts';
import { auditDevopsSources } from '../src/workflow/iteration/devops-audit';
import { recordStepCompletion } from '../src/workflow/iteration/step-completion';

const execFileAsync = promisify(execFile);

const REPO_PATH = '/tmp/ws/app';

function makeStore(): {
  store: StepRunStore;
  outputs: { stepRunId: string; report: string }[];
  updates: { id: string; status?: StepRunStatus }[];
} {
  const outputs: { stepRunId: string; report: string }[] = [];
  const updates: { id: string; status?: StepRunStatus }[] = [];
  const run = { id: 'run-1' } as StepRun;
  const store: StepRunStore = {
    async createStepRun() {
      return run;
    },
    async updateStepRun(id, patch) {
      updates.push({ id, status: patch.status });
      return { ...run, ...patch } as StepRun;
    },
    async appendStepRunEvent() {},
    async createStepOutput(input) {
      outputs.push({ stepRunId: input.stepRunId, report: input.report });
      return { id: 'out-1' } as StepOutput;
    },
  };
  return { store, outputs, updates };
}

function makeDeps(store: StepRunStore, git: FakeGitService, sse: InMemorySseHub): WorkflowDeps {
  return {
    container: new FakeContainerController(),
    git,
    pi: new FakePiRunner(),
    sse,
    mr: new FakeMrClient(),
    control: new InMemoryStepSessionRegistry(),
    store,
  };
}

const iteration: Iteration = {
  id: 'it-1',
  issue_id: 'issue-1',
  number: 1,
  context: 'ctx',
  review_context: '',
  is_review_need: false,
  steps: [PipelineStep.devops],
  status: 'running',
  created_at: '2026-06-01T00:00:00.000Z',
  updated_at: '2026-06-01T00:00:00.000Z',
};

const input = {
  issue: { id: 'issue-1', title: 'T', pipelineSteps: [PipelineStep.devops] },
  iteration,
  repositories: [],
} as RunIterationInput;

const result = {
  step: PipelineStep.devops,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: 'devops ok' },
  stdout: '',
  stderr: '',
} as StepExecutionResult;

const completionInput = (git: FakeGitService, sse: InMemorySseHub, store: StepRunStore) => ({
  deps: makeDeps(store, git, sse),
  input,
  step: PipelineStep.devops,
  stepRun: { id: 'run-1' } as StepRun,
  status: StepRunStatus.success,
  workspaceHostDir: '/tmp/ws',
  repoWorkspaces: [{ repoUrl: 'https://example.com/app.git', path: REPO_PATH, branch: 'main' }],
  result,
  report: result.report,
});

describe('devops audit gate', () => {
  it('auditDevopsSources сообщает репозиторий и файлы tracked-изменений', async () => {
    const git = new FakeGitService();
    git.trackedChangesByPath[REPO_PATH] = ['src/a.ts', 'src/b.ts'];
    const messages = await auditDevopsSources(git, [
      { repoUrl: 'https://example.com/app.git', path: REPO_PATH },
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('app');
    expect(messages[0]).toContain('src/a.ts, src/b.ts');
  });

  it('auditDevopsSources молчит, когда tracked-изменений нет', async () => {
    const git = new FakeGitService();
    const messages = await auditDevopsSources(git, [
      { repoUrl: 'https://example.com/app.git', path: REPO_PATH },
    ]);
    expect(messages).toEqual([]);
  });

  it('recordStepCompletion валит devops при tracked-изменениях и пишет fail-отчёт', async () => {
    const git = new FakeGitService();
    git.trackedChangesByPath[REPO_PATH] = ['src/a.ts'];
    const sse = new InMemorySseHub();
    const { store, outputs, updates } = makeStore();
    const events: SSEEvent[] = [];
    sse.subscribe('it-1', (event) => events.push(event));

    const status = await recordStepCompletion(completionInput(git, sse, store));

    expect(status).toBe(StepRunStatus.failed);
    expect(updates).toEqual([{ id: 'run-1', status: StepRunStatus.failed }]);
    const persisted = JSON.parse(outputs[0].report);
    expect(persisted.status).toBe(StepReportStatus.fail);
    expect(persisted.summary).toContain('src/a.ts');
    const notices = events
      .filter((event) => event.type === 'step_event')
      .map((event) => JSON.parse(event.data).event)
      .filter(
        (event) =>
          event.type === 'notice' && event.level === SessionNoticeLevel.error,
      );
    expect(notices.length).toBeGreaterThan(0);
  });

  it('recordStepCompletion пропускает devops с легальными untracked-файлами', async () => {
    const git = new FakeGitService();
    const sse = new InMemorySseHub();
    const { store, outputs, updates } = makeStore();

    const status = await recordStepCompletion(completionInput(git, sse, store));

    expect(status).toBe(StepRunStatus.success);
    expect(updates).toEqual([]);
    expect(JSON.parse(outputs[0].report).status).toBe(StepReportStatus.pass);
  });
});

describe('container kill guards', () => {
  it('pkill и killall отказывают с указанием на pid-файл', async () => {
    for (const tool of ['pkill', 'killall']) {
      await expect(
        execFileAsync(join(guardsDir(), tool), ['node']),
      ).rejects.toMatchObject({ code: 1 });
    }
  });

  it('fuser -k отказывает, fuser без -k не подменяется', async () => {
    await expect(
      execFileAsync(join(guardsDir(), 'fuser'), ['-k', '1234']),
    ).rejects.toMatchObject({ code: 1 });
    const withoutK = await execFileAsync(join(guardsDir(), 'fuser'), []).catch(
      (error: { code: number; stderr: string }) => error,
    );
    expect(withoutK.stderr ?? '').not.toContain('banned');
  });

  it('stepAgentEnv ставит guards в начало PATH и сохраняет базовый PATH', () => {
    const env = stepAgentEnv({ PATH: '/usr/bin:/bin' });
    expect(env.PATH?.startsWith(`${guardsDir()}:`)).toBe(true);
    expect(env.PATH).toContain('/usr/bin:/bin');
  });
});
