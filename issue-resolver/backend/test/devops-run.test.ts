import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { allocateDevPort, releaseIssueDevPorts } from '../src/port-allocator';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { PiLiveEvent, SSEEvent } from '@issue-resolver/shared';
import { SessionAddress } from '@issue-resolver/shared';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issues, repositories } from '../src/db/schema';
import { issueRepositories } from '../src/db/schema';
import {
  getLatestStepRunForIssue,
  getStepRunWithLog,
  listStepRunsByIssue,
} from '../src/repositories/step-runs.repo';
import type { DevOpsAgent, DevOpsResult } from '../src/workflow/devops';
import { RUN_INSTRUCTIONS_FILE } from '../src/workflow/devops';
import type { DevOpsFactory } from '../src/workflow/engine';
import type { SseHub } from '../src/sse/hub';
import { insertTag } from '../src/repositories/tags.repo';
import {
  isDevPortFree,
  resetPortAllocator,
} from '../src/port-allocator';
import {
  drainChildren,
  drainListeners,
  freePortsInWindow,
  killGroup,
  killRecordedDevServers,
  portsFreeAtStart,
  portsStillBusy,
  trackChild,
  trackListener,
} from './fixtures/dev-process-cleanup';
import { seedForeignPortClaim } from './fixtures/dev-port-claims';
import {
  collectDevOpsContext,
  isDevopsRunActive,
  runDevopsAgent,
  startRepoDevServer,
} from '../src/workflow/run-iteration.service';
import {
  isProcessAlive,
  readOwnedDevServerPid,
  stopDevServerProcess,
} from '../src/workflow/dev-server';

const REPO_URL = 'https://example.com/acme/app.git';
const LIB_URL = 'https://example.com/acme/lib.git';
const NOW = '2026-06-01T00:00:00.000Z';

class RecordingSseHub implements SseHub {
  readonly events: SSEEvent[] = [];

  publish(event: SSEEvent): void {
    this.events.push(event);
  }

  subscribe(): () => void {
    return () => {};
  }

  subscribeByIssue(): () => void {
    return () => {};
  }

  subscribeGlobal(): () => void {
    return () => {};
  }
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-devops-'));
  roots.push(root);
  return root;
}

const roots: string[] = [];

afterEach(async () => {
  await drainChildren();
  await drainListeners();
  killRecordedDevServers(roots);
  resetPortAllocator();
  expect(await portsStillBusy()).toEqual([]);
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function seedRepositoryRow(
  db: Db,
  issueId: string,
  row: {
    repository_url?: string;
    bootstrap_enabled?: boolean;
    dev_server?: boolean;
  } = {},
): string {
  const rowId = randomUUID();
  db.insert(issueRepositories)
    .values({
      id: rowId,
      issue_id: issueId,
      repository_url: row.repository_url ?? REPO_URL,
      branch_name: 'main',
      create_mr: false,
      bootstrap_enabled: row.bootstrap_enabled ?? true,
      dev_server: row.dev_server ?? false,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return rowId;
}

function seedIssue(
  db: Db,
  root: string,
  patch?: Partial<typeof issues.$inferInsert>,
  selection?: { bootstrap_enabled?: boolean; dev_server?: boolean },
) {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'DevOps run',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
      ...patch,
    })
    .run();
  db.insert(repositories)
    .values({
      id: randomUUID(),
      url: REPO_URL,
      full_name: 'acme/app',
      run_instructions: null,
      run_instructions_status: 'unknown',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  const repoRowId = seedRepositoryRow(db, issueId, selection ?? { dev_server: true });
  return { issueId, repoDir: join(root, issueId, 'app'), repoRowId };
}

function makeClonedRepo(repoDir: string): void {
  mkdirSync(join(repoDir, '.git'), { recursive: true });
}

beforeAll(async () => {
  portsFreeAtStart.push(...(await freePortsInWindow()));
});

type AgentBehaviour = (
  repoName: string,
  emit: {
    stdout: (chunk: string) => void;
    stderr: (chunk: string) => void;
    event: (event: PiLiveEvent) => void;
  },
) => Promise<DevOpsResult> | DevOpsResult;

function trackingFactory(behaviour: AgentBehaviour): {
  factory: DevOpsFactory;
  calls: Array<{
    repoName: string;
    devServerPort?: number;
    stepRunId?: string;
    credentials?: string | null;
  }>;
} {
  const calls: Array<{
    repoName: string;
    devServerPort?: number;
    stepRunId?: string;
    credentials?: string | null;
  }> = [];
  const factory: DevOpsFactory = (params) => {
    const agent: DevOpsAgent = {
      async runDevOps(_workspaceDir, _repoUrl, repoName, devServerPort) {
        calls.push({
          repoName,
          ...(devServerPort !== undefined ? { devServerPort } : {}),
          ...(params.stepRunId ? { stepRunId: params.stepRunId } : {}),
          credentials: params.credentials,
        });
        return behaviour(repoName, {
          stdout: (chunk) => params.onStdout?.(chunk),
          stderr: (chunk) => params.onStderr?.(chunk),
          event: (event) => params.onEvent?.(event),
        });
      },
    };
    return agent;
  };
  return { factory, calls };
}

function buildDeps(
  db: Db,
  root: string,
  factory: DevOpsFactory,
  sse: RecordingSseHub,
) {
  return {
    db,
    sse,
    devopsFactory: factory,
    workspaceRoot: root,
    local: true,
    devopsModel: 'gpt-test',
    devServerStartupMs: 300,
  };
}

describe('runDevopsAgent — прогон DevOps на уровне задачи', () => {
  it('создаёт devops step_run без итерации и завершает его успехом', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => ({
      success: true,
      instructions: '# Install\nnpm ci',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run).not.toBeNull();
    expect(run?.status).toBe('success');
    expect(run?.iteration_id).toBeNull();
    expect(run?.context).toBe('manual');
    expect(isDevopsRunActive(issueId)).toBe(false);
  });

  it('тестовый аккаунт репозитория уезжает в devops-агент', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    db.update(repositories)
      .set({ test_credentials: 'https://dev.example.com · robot · secret' })
      .where(eq(repositories.url, REPO_URL))
      .run();
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: '# Install\nnpm ci',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(calls[0]?.credentials).toBe('https://dev.example.com · robot · secret');
  });

  it('пишет реальный stdout/stderr и события сессии в step_output', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory((repoName, emit) => {
      emit.stdout(`npm ci ${repoName}`);
      emit.stderr('warn: deprecated');
      emit.event({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'собрал инструкции' },
      });
      return { success: true, instructions: '# Install', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    const withLog = await getStepRunWithLog(db, run?.id ?? '');
    expect(withLog?.stdout).toContain('npm ci app');
    expect(withLog?.stderr).toContain('warn: deprecated');
    expect(withLog?.sessionId).toBe(`issue.${issueId}.devops`);
    expect(JSON.parse(withLog?.report ?? '{}').summary).toContain('1/1');
  });

  it('сохраняет сгенерированные инструкции в репозиторий задачи', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => ({
      success: true,
      instructions: '# Run\nyarn dev',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const repo = db
      .select()
      .from(repositories)
      .where(eq(repositories.url, REPO_URL))
      .get();
    expect(repo?.run_instructions).toBe('# Run\nyarn dev');
    expect(repo?.run_instructions_status).toBe('generated');
  });

  it('чистит прошлые RUN_INSTRUCTIONS.md и DEV_SERVER.sh перед прогоном', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    writeFileSync(join(repoDir, RUN_INSTRUCTIONS_FILE), '# stale');
    writeFileSync(join(repoDir, 'DEV_SERVER.sh'), '#!/bin/sh\nstale');
    const { factory } = trackingFactory((_repoName, emit) => {
      emit.stdout('go');
      return { success: true, instructions: '# fresh', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(existsSync(join(repoDir, RUN_INSTRUCTIONS_FILE))).toBe(false);
    expect(existsSync(join(repoDir, 'DEV_SERVER.sh'))).toBe(false);
  });

  it('при ошибке агента помечает прогон failed и репозиторий failed', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => ({
      success: false,
      instructions: null,
      error: 'нет package.json',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('failed');
    expect(run?.feedback).toContain('app: нет package.json');
    const repo = db
      .select()
      .from(repositories)
      .where(eq(repositories.url, REPO_URL))
      .get();
    expect(repo?.run_instructions_status).toBe('failed');
  });

  it('не вызывает агента, когда клона нет, и объясняет причину', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoRowId } = seedIssue(db, root);
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: 'x',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(calls).toHaveLength(0);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('failed');
    expect(run?.feedback).toContain('клон отсутствует');
  });

  it('исключает репозитории с выключенным bootstrap', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: 'x',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL, bootstrap_enabled: false }],
    });

    expect(calls).toHaveLength(0);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('failed');
    expect(run?.feedback).toContain('исключены');
  });

  it('передает порт dev-сервера и адрес сессии задачи агенту', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, { dev_server_port: 5199 });
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: 'x',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const sessionId = SessionAddress.forIssueRun(issueId, 'devops').toString();
    expect(calls[0]?.devServerPort).toBe(5199);
    expect(calls[0]?.stepRunId).toBe(sessionId);
  });

  it('публикует step_status: running с шагом devops и терминальный статус', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory((_repoName, emit) => {
      emit.stdout('npm ci');
      return { success: true, instructions: 'x', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const sessionId = SessionAddress.forIssueRun(issueId, 'devops').toString();
    const statuses = sse.events.filter(
      (event) => event.type === 'step_status' && event.stepRunId === sessionId,
    );
    expect(statuses).toHaveLength(2);
    expect(JSON.parse(statuses[0]?.data ?? '{}')).toMatchObject({
      status: 'running',
      step: 'devops',
      model: 'gpt-test',
    });
    expect(statuses[1]?.data).toBe('success');
    const logs = sse.events.filter(
      (event) => event.type === 'log' && event.stepRunId === sessionId,
    );
    expect(logs.map((event) => event.data)).toContain('npm ci');
  });

  it('второй прогон во время активного не создаёт новую запись', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { factory, calls } = trackingFactory(async (repoName, emit) => {
      emit.stdout('busy');
      await gate;
      return { success: true, instructions: repoName, stats: null };
    });
    const deps = buildDeps(db, root, factory, sse);

    const first = runDevopsAgent(deps, {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });
    while (calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(isDevopsRunActive(issueId)).toBe(true);

    await runDevopsAgent(deps, {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
      trigger: 'manual',
    });

    release();
    await first;

    const runs = await listStepRunsByIssue(db, issueId);
    expect(runs.filter((run) => run.step === 'devops')).toHaveLength(1);
  });

  it('attempt растёт с каждым прогоном задачи', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => ({
      success: true,
      instructions: 'x',
      stats: null,
    }));
    const deps = buildDeps(db, root, factory, sse);

    await runDevopsAgent(deps, {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });
    await runDevopsAgent(deps, {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const runs = await listStepRunsByIssue(db, issueId);
    const attempts = runs
      .filter((run) => run.step === 'devops')
      .map((run) => run.attempt)
      .sort();
    expect(attempts).toEqual([1, 2]);
  });
});

describe('devops прогон — сохраняемый отчёт для UI', () => {
  it('step_output несёт report со статусом pass и сводкой по репозиториям', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => ({
      success: true,
      instructions: 'x',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    const withLog = await getStepRunWithLog(db, run?.id ?? '');
    expect(JSON.parse(withLog?.report ?? '{}')).toMatchObject({
      status: 'pass',
      summary: 'DevOps: 1/1 репозиториев; dev-сервер не запущен: нет app/DEV_SERVER.sh',
    });
  });

  it('освобождает флаг активного прогона даже при неудаче', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => ({
      success: false,
      instructions: null,
      error: 'упал',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(isDevopsRunActive(issueId)).toBe(false);
  });

  it('пишет инструкции в строку с browse-URL, когда задача ссылается на clone-URL', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoRowId } = seedIssue(db, root);
    db.update(repositories)
      .set({
        url: 'https://b.yadro.com/projects/KOS/repos/metromost_web/browse',
        clone_url: 'https://b.yadro.com/scm/kos/metromost_web.git',
      })
      .where(eq(repositories.url, REPO_URL))
      .run();
    db.update(issueRepositories)
      .set({ repository_url: 'https://b.yadro.com/scm/kos/metromost_web.git' })
      .where(eq(issueRepositories.id, repoRowId))
      .run();
    makeClonedRepo(join(root, issueId, 'metromost_web'));
    const { factory } = trackingFactory(() => ({
      success: true,
      instructions: '# Install\npnpm ci',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: 'https://b.yadro.com/scm/kos/metromost_web.git' },
      ],
    });

    const repo = db
      .select()
      .from(repositories)
      .where(eq(repositories.url, 'https://b.yadro.com/projects/KOS/repos/metromost_web/browse'))
      .get();
    expect(repo?.run_instructions).toBe('# Install\npnpm ci');
    expect(repo?.run_instructions_status).toBe('generated');
  });

  it('отмечает failed именно ту строку реестра, где лежит browse-URL', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoRowId } = seedIssue(db, root);
    db.update(repositories)
      .set({
        url: 'https://b.yadro.com/projects/KOS/repos/metromost_web/browse',
        clone_url: null,
        run_instructions: '# Старые инструкции',
        run_instructions_status: 'generated',
      })
      .where(eq(repositories.url, REPO_URL))
      .run();
    db.update(issueRepositories)
      .set({ repository_url: 'https://b.yadro.com/scm/kos/metromost_web.git' })
      .where(eq(issueRepositories.id, repoRowId))
      .run();
    makeClonedRepo(join(root, issueId, 'metromost_web'));
    const { factory } = trackingFactory(() => ({
      success: false,
      instructions: null,
      error: 'dev-сервер не поднялся',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: 'https://b.yadro.com/scm/kos/metromost_web.git' },
      ],
    });

    const repo = db
      .select()
      .from(repositories)
      .where(eq(repositories.url, 'https://b.yadro.com/projects/KOS/repos/metromost_web/browse'))
      .get();
    expect(repo?.run_instructions_status).toBe('failed');
    expect(repo?.run_instructions).toBeNull();
  });
});

describe('collectDevOpsContext — имена репозиториев из реестра', () => {
  it('называет репозиторий по тегу его настоящим именем, а не хвостом browse-URL', () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const repoId = randomUUID();
    db.insert(repositories)
      .values({
        id: repoId,
        url: 'https://b.yadro.com/projects/KOS/repos/metromost_web/browse',
        clone_url: 'https://b.yadro.com/scm/kos/metromost_web.git',
        run_instructions: '# Install\npnpm ci',
        run_instructions_status: 'generated',
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    const tag = insertTag(db, {
      name: 'metromost',
      repositories: [{ repository_id: repoId, bootstrap_enabled: true }],
    });
    const { issueId } = seedIssue(db, root, { tag_id: tag.id }, {
      dev_server: false,
    });
    const metromostRowId = seedRepositoryRow(db, issueId, {
      repository_url: 'https://b.yadro.com/scm/kos/metromost_web.git',
      dev_server: true,
    });

    const context = collectDevOpsContext(db, issueId, [
      { id: metromostRowId, repository_url: 'https://b.yadro.com/scm/kos/metromost_web.git' },
    ]);

    expect(context.reposNames).toBe('metromost_web');
    expect(context.reposRequireDevServer).toBe('metromost_web');
    expect(context.reposInstructions).toContain('### metromost_web');
    expect(context.reposInstructions).toContain('pnpm ci');
  });

  it('в reposRequireDevServer кладёт флаг dev_server, а не bootstrap', () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoRowId } = seedIssue(db, root, undefined, { dev_server: false });
    const libRowId = seedRepositoryRow(db, issueId, { repository_url: LIB_URL, dev_server: true });

    const context = collectDevOpsContext(db, issueId, [
      { id: repoRowId, repository_url: REPO_URL },
      { id: libRowId, repository_url: LIB_URL },
    ]);

    expect(context.reposNames).toBe('app, lib');
    expect(context.reposRequireDevServer).toBe('lib');
  });

  it('молчит про dev-сервер, когда ни одна строка не помечена', () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoRowId } = seedIssue(db, root, undefined, { dev_server: false });

    const context = collectDevOpsContext(db, issueId, [
      { id: repoRowId, repository_url: REPO_URL },
    ]);

    expect(context.reposRequireDevServer).toBeNull();
  });
});

describe('entry-порт владеет система, а не агент', () => {
  afterEach(() => {
    resetPortAllocator();
  });

  it('ран без назначенного порту получает порт из диапазона и записывает его в задачу', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: '# Run\nnpm start',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const port = calls[0]?.devServerPort;
    expect(port).toBeGreaterThanOrEqual(5100);
    expect(port).toBeLessThanOrEqual(5299);
    const stored = db
      .select({ port: issues.dev_server_port })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get()?.port;
    expect(stored).toBe(port);
  });

  it('ничего не собрано — порт возвращается аллокатору, задача очищена', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => ({
      success: false,
      instructions: null,
      error: 'сборка не удалась',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(calls[0]?.devServerPort).toBeDefined();
    expect(
      db
        .select({ port: issues.dev_server_port })
        .from(issues)
        .where(eq(issues.id, issueId))
        .get()?.port,
    ).toBeNull();
  });
});

describe('startRepoDevServer передаёт системе выделенный порт скрипту', () => {
  it('DEV_SERVER.sh видит PORT, который выделила система', async () => {
    const root = tempRoot();
    const repoDir = join(root, 'app');
    mkdirSync(repoDir, { recursive: true });
    const scriptPath = join(repoDir, 'DEV_SERVER.sh');
    const marker = join(repoDir, 'port.txt');
    writeFileSync(scriptPath, `#!/bin/sh\necho "$PORT" > "${marker}"\n`);
    chmodSync(scriptPath, 0o755);

    const pid = startRepoDevServer(root, 'app', 5199);
    expect(pid).not.toBeNull();

    const readMarker = () =>
      existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '';

    const deadline = Date.now() + 3000;
    let port = readMarker();
    while (port === '' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      port = readMarker();
    }

    expect(port).toBe('5199');
    try {
      process.kill(pid as number, 'SIGKILL');
    } catch (error) {
      void error;
    }
  });
});

describe('runDevopsAgent — checkout под другим именем', () => {
  afterEach(() => {
    resetPortAllocator();
  });

  function nestedCheckoutOf(
    workspaceDir: string,
    dirName: string,
    url: string,
  ): string {
    const dir = join(workspaceDir, 'reference', dirName);
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(
      join(dir, '.git', 'config'),
      `[remote "origin"]\n\turl = ${url}\n`,
    );
    return dir;
  }

  function argRecordingFactory(
    onRun?: (repoDir: string) => void,
  ): {
    factory: DevOpsFactory;
    runs: Array<{ workspaceDir: string; repoName: string; repoPath?: string }>;
  } {
    const runs: Array<{ workspaceDir: string; repoName: string; repoPath?: string }> =
      [];
    const factory: DevOpsFactory = () => ({
      async runDevOps(
        workspaceDir: string,
        _repoUrl: string,
        repoName: string,
        _devServerPort?: number,
        repoPath?: string,
      ): Promise<DevOpsResult> {
        runs.push({ workspaceDir, repoName, repoPath });
        if (repoPath !== undefined) onRun?.(join(workspaceDir, repoPath));
        return { success: true, instructions: '# Run', stats: null };
      },
    });
    return { factory, runs };
  }

  function scriptWritingMarker(repoDir: string, markerName: string): void {
    const scriptPath = join(repoDir, 'DEV_SERVER.sh');
    writeFileSync(
      scriptPath,
      `#!/bin/sh\ntouch "${join(repoDir, markerName)}"\nexit 0\n`,
    );
    chmodSync(scriptPath, 0o755);
  }

  it('bootstrap-репа в reference-папке: агент идёт по разрешённому пути', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    const nested = nestedCheckoutOf(join(root, issueId), 'app-nest', REPO_URL);
    writeFileSync(join(nested, RUN_INSTRUCTIONS_FILE), '# stale');
    writeFileSync(join(nested, 'DEV_SERVER.sh'), '#!/bin/sh\nstale');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, RUN_INSTRUCTIONS_FILE), '# decoy');
    const { factory, runs } = argRecordingFactory();

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual({
      workspaceDir: join(root, issueId),
      repoName: 'app',
      repoPath: join('reference', 'app-nest'),
    });
    expect(existsSync(join(nested, RUN_INSTRUCTIONS_FILE))).toBe(false);
    expect(existsSync(join(nested, 'DEV_SERVER.sh'))).toBe(false);
    expect(existsSync(join(repoDir, RUN_INSTRUCTIONS_FILE))).toBe(true);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('success');
    expect(run?.feedback ?? '').not.toContain('клон отсутствует');
  });

  it('точка входа dev-сервера стартует из разрешённой папки', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    const nested = nestedCheckoutOf(join(root, issueId), 'app-nest', REPO_URL);
    mkdirSync(repoDir, { recursive: true });
    scriptWritingMarker(repoDir, 'canonical-started.txt');
    const { factory } = argRecordingFactory((repoDirOfRun) => {
      scriptWritingMarker(repoDirOfRun, 'nested-started.txt');
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const marker = join(nested, 'nested-started.txt');
    const deadline = Date.now() + 3000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(repoDir, 'canonical-started.txt'))).toBe(false);
  });

  it('shallow-клон не отдаётся агенту: прогон называет его неполным', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoRowId } = seedIssue(db, root);
    const nested = join(root, issueId, 'reference', 'app-nest');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(
      join(nested, '.git', 'config'),
      `[remote "origin"]\n\turl = ${REPO_URL}\n`,
    );
    writeFileSync(join(nested, '.git', 'shallow'), '534caad000000000000000000000000000000000\n');
    const { factory, runs } = argRecordingFactory();

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(runs).toHaveLength(0);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('failed');
    expect(run?.feedback).toContain('клон неполный (shallow/blobless): app');
    expect(run?.feedback ?? '').not.toContain('клон отсутствует');
  });

  it('неполный и отсутствующий названы отдельно в одном фидбеке', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoRowId } = seedIssue(db, root);
    const nested = join(root, issueId, 'reference', 'app-nest');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(
      join(nested, '.git', 'config'),
      `[remote "origin"]\n\turl = ${REPO_URL}\n\tpartialclonefilter = blob:none\n`,
    );
    const libRowId = seedRepositoryRow(db, issueId, { repository_url: LIB_URL });
    const { factory, runs } = argRecordingFactory();

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: REPO_URL },
        { id: libRowId, repository_url: LIB_URL },
      ],
    });

    expect(runs).toHaveLength(0);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.feedback).toContain('клон отсутствует: lib');
    expect(run?.feedback).toContain('клон неполный (shallow/blobless): app');
  });

  it('каноническая папка остаётся путём репы', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    writeFileSync(join(repoDir, RUN_INSTRUCTIONS_FILE), '# stale');
    const { factory, runs } = argRecordingFactory();

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(runs[0]?.repoPath).toBe('app');
    expect(existsSync(join(repoDir, RUN_INSTRUCTIONS_FILE))).toBe(false);
  });

  it('чужой checkout под другим именем — тот же ответ: клона нет', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoRowId } = seedIssue(db, root);
    nestedCheckoutOf(join(root, issueId), 'other-nest', LIB_URL);
    const { factory, runs } = argRecordingFactory();

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(runs).toHaveLength(0);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('failed');
    expect(run?.feedback).toContain('клон отсутствует: app');
  });
});

describe('точка входа dev-сервера', () => {
  afterEach(() => {
    resetPortAllocator();
  });

  function scriptWritingMarker(repoDir: string): void {
    const scriptPath = join(repoDir, 'DEV_SERVER.sh');
    writeFileSync(
      scriptPath,
      `#!/bin/sh\ntouch "${join(repoDir, 'started.txt')}"\nexit 0\n`,
    );
    chmodSync(scriptPath, 0o755);
  }

  async function waitForMarker(markerPath: string, timeoutMs = 2000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(markerPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return existsSync(markerPath);
  }

  it('стартует скрипт строки с dev_server, а не первого bootstrap-репозитория', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, undefined, {
      dev_server: false,
    });
    const libRowId = seedRepositoryRow(db, issueId, { repository_url: LIB_URL, dev_server: true });
    const libDir = join(root, issueId, 'lib');
    makeClonedRepo(repoDir);
    makeClonedRepo(libDir);
    const { factory } = trackingFactory((repoName) => {
      scriptWritingMarker(repoName === 'lib' ? libDir : repoDir);
      return { success: true, instructions: '# Run', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: REPO_URL },
        { id: libRowId, repository_url: LIB_URL },
      ],
    });

    expect(await waitForMarker(join(libDir, 'started.txt'))).toBe(true);
    expect(existsSync(join(repoDir, 'started.txt'))).toBe(false);
  });

  it('не стартует ничего без помеченной строки и называет причину', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, undefined, {
      dev_server: false,
    });
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => {
      scriptWritingMarker(repoDir);
      return { success: true, instructions: '# Run', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    expect(existsSync(join(repoDir, 'started.txt'))).toBe(false);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('success');
    expect(run?.feedback).toContain('нет репозитория-точки входа');
    expect(
      db.select().from(issues).where(eq(issues.id, issueId)).get()?.dev_server_pid,
    ).toBeNull();
  });

  it('не стартует точку входа, исключённую из сборки', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, undefined, {
      bootstrap_enabled: false,
      dev_server: true,
    });
    const libDir = join(root, issueId, 'lib');
    const libRowId = seedRepositoryRow(db, issueId, { repository_url: LIB_URL });
    makeClonedRepo(repoDir);
    makeClonedRepo(libDir);
    const { factory } = trackingFactory(() => {
      scriptWritingMarker(libDir);
      return { success: true, instructions: '# Run', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: REPO_URL, bootstrap_enabled: false },
        { id: libRowId, repository_url: LIB_URL },
      ],
    });

    expect(existsSync(join(libDir, 'started.txt'))).toBe(false);
    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('success');
    expect(run?.feedback).toContain('app не участвовала в этом прогоне');
  });

  it('точка входа вне прогона не портит отчёт, когда её порт отвечает', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, undefined, {
      bootstrap_enabled: false,
      dev_server: true,
    });
    const libDir = join(root, issueId, 'lib');
    const libRowId = seedRepositoryRow(db, issueId, { repository_url: LIB_URL });
    makeClonedRepo(repoDir);
    makeClonedRepo(libDir);
    const port = await allocateDevPort(issueId, []);
    const child = trackChild(
      spawn(
      process.execPath,
      [
        '-e',
        `require('node:http')
          .createServer((_request, response) => response.end('ok'))
          .listen(${port}, '127.0.0.1');`,
      ],
      { cwd: libDir, stdio: 'ignore', detached: false },
      ),
    );
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 400));
    db.update(issues)
      .set({ dev_server_port: port, dev_server_pid: child.pid })
      .where(eq(issues.id, issueId))
      .run();
    const { factory } = trackingFactory(() => ({
      success: true,
      instructions: '# Run',
      stats: null,
    }));

    try {
      await runDevopsAgent(buildDeps(db, root, factory, sse), {
        issueId,
        repositories: [
          { id: repoRowId, repository_url: REPO_URL, bootstrap_enabled: false },
          { id: libRowId, repository_url: LIB_URL },
        ],
      });

      const run = await getLatestStepRunForIssue(db, issueId, 'devops');
      expect(run?.status).toBe('success');
      expect(run?.feedback).toBeNull();
    const storedPort = db
      .select({ port: issues.dev_server_port })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get()?.port;
    expect(storedPort).toBe(port);
    } finally {
      if (child.pid !== undefined) process.kill(child.pid, 'SIGKILL');
      releaseIssueDevPorts(issueId);
    }
  });

  it('стартует скрипт bootstrap-репозитория, когда точка входа — он сам', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    const libRowId = seedRepositoryRow(db, issueId, { repository_url: LIB_URL });
    const libDir = join(root, issueId, 'lib');
    makeClonedRepo(repoDir);
    makeClonedRepo(libDir);
    const { factory } = trackingFactory((repoName) => {
      scriptWritingMarker(repoName === 'app' ? repoDir : libDir);
      return { success: true, instructions: '# Run', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: REPO_URL },
        { id: libRowId, repository_url: LIB_URL },
      ],
    });

    expect(await waitForMarker(join(repoDir, 'started.txt'))).toBe(true);
    expect(existsSync(join(libDir, 'started.txt'))).toBe(false);
  });

  it('точка входа в середине списка из трёх репозиториев — стартует только она', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, undefined, {
      dev_server: false,
    });
    const libRowId = seedRepositoryRow(db, issueId, {
      repository_url: LIB_URL,
      dev_server: true,
    });
    const webRowId = seedRepositoryRow(db, issueId, {
      repository_url: 'https://example.com/acme/web.git',
    });
    const libDir = join(root, issueId, 'lib');
    const webDir = join(root, issueId, 'web');
    makeClonedRepo(repoDir);
    makeClonedRepo(libDir);
    makeClonedRepo(webDir);
    const { factory } = trackingFactory((repoName) => {
      scriptWritingMarker(join(root, issueId, repoName));
      return { success: true, instructions: '# Run', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [
        { id: repoRowId, repository_url: REPO_URL },
        { id: libRowId, repository_url: LIB_URL },
        { id: webRowId, repository_url: 'https://example.com/acme/web.git' },
      ],
    });

    expect(await waitForMarker(join(libDir, 'started.txt'))).toBe(true);
    expect(existsSync(join(repoDir, 'started.txt'))).toBe(false);
    expect(existsSync(join(webDir, 'started.txt'))).toBe(false);
  });

  it('поднятый скриптом порт отвечает, и порт с pid ложатся в задачу', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const scriptPath = join(repoDir, 'DEV_SERVER.sh');
    const { factory } = trackingFactory(() => {
      writeFileSync(
        scriptPath,
        `#!/bin/sh\nexec "${process.execPath}" -e "require('node:http')\n          .createServer((_request, response) => response.end('ok'))\n          .listen(Number(process.env.PORT), '127.0.0.1');"\n`,
      );
      chmodSync(scriptPath, 0o755);
      return { success: true, instructions: '# Run', stats: null };
    });

    try {
      await runDevopsAgent(
        { ...buildDeps(db, root, factory, sse), devServerStartupMs: 5000 },
        { issueId, repositories: [{ id: repoRowId, repository_url: REPO_URL }] },
      );

      const row = db.select().from(issues).where(eq(issues.id, issueId)).get();
      const port = row?.dev_server_port ?? 0;
      const pid = row?.dev_server_pid ?? 0;
      expect(port).toBeGreaterThan(0);
      expect(pid).toBeGreaterThan(0);
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(await response.text()).toBe('ok');
      const run = await getLatestStepRunForIssue(db, issueId, 'devops');
      expect(run?.status).toBe('success');
      expect(run?.feedback).toBeNull();
    } finally {
      releaseIssueDevPorts(issueId);
    }
  });
});

describe('учёт dev-сервера после прогона DevOps', () => {
  it('startRepoDevServer оставляет pid в .dev-server.pid и снимает его без скрипта', () => {
    const root = tempRoot();
    const repoDir = join(root, 'app');
    mkdirSync(repoDir, { recursive: true });
    const pidFile = join(repoDir, '.dev-server.pid');

    expect(startRepoDevServer(root, 'app', 5198)).toBeNull();
    expect(existsSync(pidFile)).toBe(false);

    const scriptPath = join(repoDir, 'DEV_SERVER.sh');
    writeFileSync(scriptPath, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(scriptPath, 0o755);

    const pid = startRepoDevServer(root, 'app', 5198);
    expect(pid).toBeGreaterThan(0);
    expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(pid));

    try {
      process.kill(-(pid as number), 'SIGKILL');
    } catch {
      process.kill(pid as number, 'SIGKILL');
    }
    rmSync(pidFile, { force: true });
  });

  it('принимает оставленный агентом сервер: pid в БД, статус success', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const server = trackListener(createServer((_request, response) => response.end('ok')));
    let port = 0;
    let agentPid = 0;

    const factory: DevOpsFactory = () => ({
      async runDevOps(_workspaceDir, _repoUrl, _repoName, devServerPort) {
        port = devServerPort ?? 0;
        writeFileSync(join(repoDir, 'DEV_SERVER.sh'), '#!/bin/sh\nexec sleep 30\n');
        chmodSync(join(repoDir, 'DEV_SERVER.sh'), 0o755);
        const child = trackChild(spawn('sleep', ['30'], {
          cwd: repoDir,
          detached: true,
          stdio: 'ignore',
        }));
        child.unref();
        agentPid = child.pid ?? 0;
        writeFileSync(join(repoDir, '.dev-server.pid'), `${agentPid}\n`);
        await new Promise<void>((resolve) =>
          server.listen(port, '127.0.0.1', () => resolve()),
        );
        return { success: true, instructions: '# Run', stats: null };
      },
    });

    try {
      await runDevopsAgent(buildDeps(db, root, factory, sse), {
        issueId,
        repositories: [{ id: repoRowId, repository_url: REPO_URL }],
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      killGroup(agentPid);
    }

    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('success');
    const withLog = await getStepRunWithLog(db, run?.id ?? '');
    expect(JSON.parse(withLog?.report ?? '{}')).toMatchObject({
      summary: 'DevOps: 1/1 репозиториев',
    });
    const issue = db.select().from(issues).where(eq(issues.id, issueId)).get();
    expect(issue?.dev_server_port).toBe(port);
    expect(issue?.dev_server_pid).toBe(agentPid);
    expect(agentPid).toBeGreaterThan(0);
  });

  it('помечает репозиторий failed, если скрипт есть, а порт не отвечает', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory } = trackingFactory(() => {
      writeFileSync(join(repoDir, 'DEV_SERVER.sh'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(repoDir, 'DEV_SERVER.sh'), 0o755);
      return { success: true, instructions: '# Run', stats: null };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const run = await getLatestStepRunForIssue(db, issueId, 'devops');
    expect(run?.status).toBe('failed');
    expect(run?.feedback).toContain('dev server не отвечает');
    const issue = db.select().from(issues).where(eq(issues.id, issueId)).get();
    expect(issue?.dev_server_pid).toBeNull();
  });
});

describe('чужой процесс не получает pid-файл задачи', () => {
  it('readOwnedDevServerPid игнорирует pid процесса из другой директории', () => {
    const root = tempRoot();
    const repoDir = join(root, 'app');
    mkdirSync(repoDir, { recursive: true });
    const foreign = trackChild(spawn('sleep', ['30'], { stdio: 'ignore' }));
    try {
      writeFileSync(join(repoDir, '.dev-server.pid'), `${foreign.pid}\n`);
      expect(readOwnedDevServerPid(root, 'app')).toBeNull();
    } finally {
      killGroup(foreign.pid ?? 0);
    }
  });

  it('readOwnedDevServerPid принимает pid процесса, запущенного из репозитория', async () => {
    const root = tempRoot();
    const repoDir = join(root, 'app');
    mkdirSync(repoDir, { recursive: true });
    const own = trackChild(
      spawn('sleep', ['30'], {
        cwd: repoDir,
        detached: true,
        stdio: 'ignore',
      }),
    );
    own.unref();
    const pid = own.pid ?? 0;
    try {
      writeFileSync(join(repoDir, '.dev-server.pid'), `${pid}\n`);
      const deadline = Date.now() + 2000;
      while (!existsSync(`/proc/${pid}/cwd`) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(pid).toBeGreaterThan(0);
      expect(readOwnedDevServerPid(root, 'app')).toBe(pid);
    } finally {
      killGroup(pid);
    }
  });

  it('stopDevServerProcess не убивает процесс, чья cwd вне рабочей папки', async () => {
    const root = tempRoot();
    const repoDir = join(root, 'app');
    mkdirSync(repoDir, { recursive: true });
    const foreign = trackChild(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const pid = foreign.pid ?? 0;
    await stopDevServerProcess(pid, repoDir);
    expect(isProcessAlive(pid)).toBe(true);
    killGroup(pid);
  });
});

describe('занятый порт задачи', () => {
  afterEach(() => {
    resetPortAllocator();
  });

  it('выделяет новый порт, если сохранённый держит чужой процесс', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const foreign = trackListener(
      createServer((_request, response) => response.end('foreign')),
    );
    await new Promise<void>((resolve) =>
      foreign.listen(0, '127.0.0.1', () => resolve()),
    );
    const occupied = (foreign.address() as { port: number }).port;
    const { issueId, repoDir, repoRowId } = seedIssue(db, root, {
      dev_server_port: occupied,
      dev_server_pid: null,
    });
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: '# Run\nnpm start',
      stats: null,
    }));

    try {
      await runDevopsAgent(buildDeps(db, root, factory, sse), {
        issueId,
        repositories: [{ id: repoRowId, repository_url: REPO_URL }],
      });
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }

    const allocated = calls[0]?.devServerPort;
    expect(allocated).toBeDefined();
    expect(allocated).not.toBe(occupied);
    expect(allocated).toBeGreaterThanOrEqual(5100);
    expect(allocated).toBeLessThanOrEqual(5299);
    expect(
      db
        .select({ port: issues.dev_server_port })
        .from(issues)
        .where(eq(issues.id, issueId))
        .get()?.port,
    ).toBe(allocated);
  });
});

describe('порты, заявленные другими задачами в БД', () => {
  it('прогон обходит порт, записанный у другой задачи и ещё не связанный', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const free = await freePortsInWindow();

    expect(free.length).toBeGreaterThanOrEqual(2);
    const claimed = free[0];

    expect(await isDevPortFree(claimed)).toBe(true);
    seedForeignPortClaim(db, claimed, 'Claimed port');

    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => ({
      success: true,
      instructions: '# Run\nnpm start',
      stats: null,
    }));

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const allocated = calls[0]?.devServerPort;

    expect(allocated).toBeDefined();
    expect(allocated).not.toBe(claimed);
    expect(allocated).toBeGreaterThan(claimed);
    expect(
      db
        .select({ port: issues.dev_server_port })
        .from(issues)
        .where(eq(issues.id, issueId))
        .get()?.port,
    ).toBe(allocated);
    expect(await isDevPortFree(claimed)).toBe(true);

    releaseIssueDevPorts(issueId);
  });

  it('исключение после выдачи порта снимает пару, и порт возвращается в пул', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const { factory, calls } = trackingFactory(() => {
      throw new Error('pi runner упал после записи порта');
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const allocated = calls[0]?.devServerPort;

    expect(calls).toHaveLength(1);
    expect(allocated).toBeDefined();
    const row = db
      .select({
        port: issues.dev_server_port,
        pid: issues.dev_server_pid,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();

    expect(row?.port).toBeNull();
    expect(row?.pid).toBeNull();
    expect(await allocateDevPort('after-throw', [])).toBe(allocated);

    releaseIssueDevPorts('after-throw');
  });

  it('исключение после записи pid оставляет пару: живой dev-сервер не теряет владельца', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const livePid = process.pid;
    const { factory, calls } = trackingFactory(() => {
      db.update(issues)
        .set({ dev_server_pid: livePid })
        .where(eq(issues.id, issueId))
        .run();
      throw new Error('точка входа запустилась, агент упал после этого');
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const row = db
      .select({
        port: issues.dev_server_port,
        pid: issues.dev_server_pid,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();

    expect(row?.pid).toBe(livePid);
    expect(row?.port).toBe(calls[0]?.devServerPort);

    releaseIssueDevPorts(issueId);
  });

  it('нулевой итог после записи pid оставляет пару: живой dev-сервер не теряет владельца', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const sse = new RecordingSseHub();
    const { issueId, repoDir, repoRowId } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    const livePid = process.pid;
    const { factory, calls } = trackingFactory(() => {
      db.update(issues)
        .set({ dev_server_pid: livePid })
        .where(eq(issues.id, issueId))
        .run();
      return {
        success: false,
        instructions: null,
        error: 'точка входа запустилась, сборка не удалась',
        stats: null,
      };
    });

    await runDevopsAgent(buildDeps(db, root, factory, sse), {
      issueId,
      repositories: [{ id: repoRowId, repository_url: REPO_URL }],
    });

    const row = db
      .select({
        port: issues.dev_server_port,
        pid: issues.dev_server_pid,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();

    expect(row?.pid).toBe(livePid);
    expect(row?.port).toBe(calls[0]?.devServerPort);

    releaseIssueDevPorts(issueId);
  });
});

describe('изоляция портов внутри файла', () => {
  it('файл не оставляет занятых портов, и освобождённая выдача возвращается в пул', async () => {
    const stillFree: number[] = [];
    for (const port of portsFreeAtStart) {
      if (await isDevPortFree(port)) stillFree.push(port);
    }
    expect(stillFree).toEqual(portsFreeAtStart);

    const first = await allocateDevPort('isolation-pin-first', []);
    releaseIssueDevPorts('isolation-pin-first');
    expect(await allocateDevPort('isolation-pin-second', [])).toBe(first);
    releaseIssueDevPorts('isolation-pin-second');
  });
});
