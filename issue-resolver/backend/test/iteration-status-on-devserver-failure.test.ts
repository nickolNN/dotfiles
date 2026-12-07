import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Iteration, SSEEvent } from '@issue-resolver/shared';
import { DesiredResult, PipelineStep, TaskStatus } from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { createDb, type Db } from '../src/db/client';
import { issueRepositories, issues, iterations } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import type { DevOpsAgent } from '../src/workflow/devops';
import type { StartIterationInput } from '../src/workflow/start-iteration';
import type {
  IterationRunDeps,
  RunIssueIterationInput,
} from '../src/workflow/service-contracts';

const mocks = vi.hoisted(() => ({
  restartDevServerForIteration: vi.fn(),
  prepareIssueWorkspace: vi.fn(),
}));

vi.mock('../src/workflow/iteration-dev-server', () => ({
  restartDevServerForIteration: mocks.restartDevServerForIteration,
}));

vi.mock('../src/workflow/prepare-issue-workspace', () => ({
  prepareIssueWorkspace: mocks.prepareIssueWorkspace,
}));

const { runIssueIteration } = await import('../src/workflow/run-iteration.service');
const { startIteration } = await import('../src/workflow/start-iteration');

const NOW = '2026-12-03T00:00:00.000Z';
const APP_URL = 'https://github.com/acme/app.git';
const RESTART_FAILURE = 'dev-сервер лёг: тестовый бросок рестарта';
const PREPARE_FAILURE = 'prepare отказал: контейнер не поднят';

let root: string;
let db: Db;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ir-devserver-fail-'));
  db = createDb(':memory:');
  mocks.restartDevServerForIteration.mockReset();
  mocks.prepareIssueWorkspace.mockReset();
});

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function startInput(
  issueId: string,
  iteration: Iteration,
  extra: Partial<StartIterationInput> = {},
): StartIterationInput {
  return {
    issue: {
      id: issueId,
      title: 'Провал prepare',
      pipelineSteps: [PipelineStep.resolve],
      description: '',
      desiredResult: DesiredResult.md,
      jiraIssueUrl: null,
    },
    iteration: {
      id: iteration.id,
      issueId,
      number: 1,
      context: 'ctx',
      steps: [PipelineStep.resolve],
    },
    models: {},
    repositories: [],
    devops: {},
    ...extra,
  };
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seed(): { issueId: string; iteration: Iteration } {
  const issueId = randomUUID();
  const iterationId = randomUUID();

  db.insert(issues)
    .values({
      id: issueId,
      title: 'Рестарт dev-сервера падает',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: TaskStatus.pending,
      dev_server_port: 5101,
      dev_server_pid: null,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();

  const iteration: Iteration = {
    id: iterationId,
    issue_id: issueId,
    number: 1,
    context: 'ctx',
    review_context: '',
    is_review_need: false,
    steps: ['resolve'],
    status: TaskStatus.pending,
    created_at: NOW,
    updated_at: NOW,
  };
  db.insert(iterations).values(iteration).run();

  db.insert(issueRepositories)
    .values({
      id: randomUUID(),
      issue_id: issueId,
      repository_url: APP_URL,
      branch_name: 'main',
      create_mr: true,
      bootstrap_enabled: true,
      dev_server: true,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();

  return { issueId, iteration };
}

function makeDeps(): { deps: IterationRunDeps; pi: FakePiRunner; sse: InMemorySseHub } {
  const pi = new FakePiRunner();
  const sse = new InMemorySseHub();
  const agent: DevOpsAgent = {
    async runDevOps() {
      return { success: true, instructions: '# Run\nnpm ci' };
    },
  };
  return {
    pi,
    sse,
    deps: {
      container: new FakeContainerController(),
      git: new FakeGitService(),
      pi,
      sse,
      mr: new FakeMrClient(),
      control: new InMemoryStepSessionRegistry(),
      devopsFactory: () => agent,
      workspaceRoot: root,
      local: true,
    } as IterationRunDeps,
  };
}

function runInput(
  issueId: string,
  iteration: Iteration,
): RunIssueIterationInput {
  return {
    issue: {
      id: issueId,
      title: 'Рестарт dev-сервера падает',
      pipelineSteps: [PipelineStep.resolve],
    },
    iteration: {
      id: iteration.id,
      issueId,
      number: 1,
      context: 'ctx',
      steps: [PipelineStep.resolve],
    },
    repositories: [
      {
        id: 'repo-row-1',
        repository_url: APP_URL,
        base_branch: 'main',
        create_mr: true,
        bootstrap_enabled: true,
        dev_server: true,
      },
    ],
    repoWorkspaces: [],
  };
}

function statusOf(db: Db, iterationId: string): string | undefined {
  return db
    .select({ status: iterations.status })
    .from(iterations)
    .where(eq(iterations.id, iterationId))
    .get()?.status;
}

function issueStatusOf(db: Db, issueId: string): string | undefined {
  return db
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.id, issueId))
    .get()?.status;
}

function orderOf(events: SSEEvent[]): string[] {
  return events.map((event) => {
    if (
      event.type !== 'iteration_status' &&
      event.type !== 'workspace_progress'
    ) {
      return event.type;
    }
    const parsed = JSON.parse(event.data) as { status?: string };
    const kind = event.type === 'iteration_status' ? 'status' : 'progress';
    return `${kind}:${parsed.status ?? ''}`;
  });
}

function progressOf(events: SSEEvent[]): Array<Record<string, unknown>> {
  return events
    .filter((event) => event.type === 'workspace_progress')
    .map((event) => JSON.parse(event.data) as Record<string, unknown>);
}

function watch(
  sse: InMemorySseHub,
  issueId: string,
  iterationId: string,
  sink: SSEEvent[],
): void {
  const listener = (event: SSEEvent): void => {
    sink.push(event);
  };
  sse.subscribe(iterationId, listener);
  sse.subscribeByIssue(issueId, listener);
}

describe('runIssueIteration — рестарт dev-сервера не держит итерацию в pending', () => {
  it('бросок рестарта: статус уходит из pending, прогон не отменяется', async () => {
    const { issueId, iteration } = seed();
    const { deps, pi, sse } = makeDeps();
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: { status: 'pass', summary: 'ok' },
      stdout: '',
      stderr: '',
    });

    const collected: SSEEvent[] = [];
    watch(sse, issueId, iteration.id, collected);

    let statusDuringRestart: string | undefined;
    mocks.restartDevServerForIteration.mockImplementation(async () => {
      statusDuringRestart = statusOf(db, iteration.id);
      throw new Error(RESTART_FAILURE);
    });

    const result = await runIssueIteration(
      db,
      deps,
      runInput(issueId, iteration),
    );

    expect(statusDuringRestart).toBe(TaskStatus.running);
    expect(result.iterationStatus).not.toBe(TaskStatus.pending);
    expect(statusOf(db, iteration.id)).toBe(result.iterationStatus);
    expect(orderOf(collected).indexOf('status:running')).toBe(0);
    expect(orderOf(collected).indexOf('status:running')).toBeLessThan(
      orderOf(collected).indexOf('progress:error'),
    );
  });

  it('причина падения уходит в workspace_progress, а не только в консоль', async () => {
    const { issueId, iteration } = seed();
    const { deps, pi, sse } = makeDeps();
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: { status: 'pass', summary: 'ok' },
      stdout: '',
      stderr: '',
    });

    const consoleErrors: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      consoleErrors.push(args.map((arg) => String(arg)).join(' '));
    });

    mocks.restartDevServerForIteration.mockRejectedValue(new Error(RESTART_FAILURE));

    const collected: SSEEvent[] = [];
    watch(sse, issueId, iteration.id, collected);

    await runIssueIteration(db, deps, runInput(issueId, iteration));

    const failures = progressOf(collected).filter(
      (progress) =>
        progress.step === 'dev_server' && progress.status === 'error',
    );

    expect(failures).toHaveLength(1);
    expect(String(failures[0]?.message)).toContain(RESTART_FAILURE);
    expect(consoleErrors.join('\n')).toContain('dev server restart failed');
    errorSpy.mockRestore();
  });

  it('бросок рестарта не оставляет незакрытого прогона задачи', async () => {
    const { issueId, iteration } = seed();
    const { deps, pi } = makeDeps();
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: { status: 'pass', summary: 'ok' },
      stdout: '',
      stderr: '',
    });
    mocks.restartDevServerForIteration.mockRejectedValue(new Error(RESTART_FAILURE));

    const result = await runIssueIteration(
      db,
      deps,
      runInput(issueId, iteration),
    );

    expect(result.iterationStatus).toBe(TaskStatus.completed);
    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.status,
    ).toBe(TaskStatus.completed);
  });

  it('успешный рестарт не добавляет error-события', async () => {
    const { issueId, iteration } = seed();
    const { deps, pi, sse } = makeDeps();
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: { status: 'pass', summary: 'ok' },
      stdout: '',
      stderr: '',
    });
    mocks.restartDevServerForIteration.mockResolvedValue(undefined);

    const collected: SSEEvent[] = [];
    watch(sse, issueId, iteration.id, collected);

    const result = await runIssueIteration(
      db,
      deps,
      runInput(issueId, iteration),
    );

    expect(result.iterationStatus).toBe(TaskStatus.completed);
    expect(progressOf(collected)).toEqual([]);
  });
});

describe('startIteration — провал prepare не оставляет висячей pending-итерации', () => {
  it('итерация становится failed, даже когда задача помечать не просят', async () => {
    const { issueId, iteration } = seed();
    const { deps } = makeDeps();
    mocks.prepareIssueWorkspace.mockRejectedValue(new Error(PREPARE_FAILURE));

    startIteration(db, deps, startInput(issueId, iteration));
    await flush();

    expect(statusOf(db, iteration.id)).toBe(TaskStatus.failed);
    expect(issueStatusOf(db, issueId)).toBe(TaskStatus.pending);
    expect(mocks.restartDevServerForIteration).not.toHaveBeenCalled();
  });

  it('с флагом помечаются failed и задача, и итерация', async () => {
    const { issueId, iteration } = seed();
    const { deps } = makeDeps();
    mocks.prepareIssueWorkspace.mockRejectedValue(new Error(PREPARE_FAILURE));

    startIteration(
      db,
      deps,
      startInput(issueId, iteration, { markIssueFailedOnPrepareError: true }),
    );
    await flush();

    expect(statusOf(db, iteration.id)).toBe(TaskStatus.failed);
    expect(issueStatusOf(db, issueId)).toBe(TaskStatus.failed);
  });

  it('причина провала уходит в iteration_status failed и в консоль', async () => {
    const { issueId, iteration } = seed();
    const { deps, sse } = makeDeps();
    mocks.prepareIssueWorkspace.mockRejectedValue(new Error(PREPARE_FAILURE));

    const consoleErrors: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      consoleErrors.push(args.map((arg) => String(arg)).join(' '));
    });
    const collected: SSEEvent[] = [];
    watch(sse, issueId, iteration.id, collected);

    startIteration(db, deps, startInput(issueId, iteration));
    await flush();
    errorSpy.mockRestore();

    const failures = collected
      .filter((event) => event.type === 'iteration_status')
      .map(
        (event) =>
          JSON.parse(event.data) as { status?: string; error?: string },
      )
      .filter((data) => data.status === TaskStatus.failed);

    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toContain(PREPARE_FAILURE);
    expect(consoleErrors.join('\n')).toContain(
      'iteration marked failed after prepare error',
    );
  });
});
