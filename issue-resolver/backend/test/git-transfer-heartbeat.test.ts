import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SESSION_HEARTBEAT_MS,
  SESSION_STALE_MS,
  StepRunStatus,
  TaskStatus,
  extractRepoNameFromUrl,
  isSessionStale,
} from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issueRepositories, issues, stepRuns } from '../src/db/schema';
import { createGitContext } from '../src/git/exec';
import { installDependencies } from '../src/git/install';
import { prepareRepos } from '../src/git/prepare';
import { FakeGitService } from '../src/git/service';
import type { GitPrepareInput, GitPrepareResult } from '../src/git/types';
import { InMemorySseHub } from '../src/sse/hub';
import { applyRepositories } from '../src/workflow/repos-apply';
import type { RepositoryRow } from '../src/workflow/repos-delta';

const NOW = '2026-06-01T00:00:00.000Z';
const REPO_A = 'https://git.example.com/acme/alpha.git';
const SLOW_REPO = 'https://git.example.com/acme/clients.git';
const TICKS_PAST_STALE = Math.ceil((SESSION_STALE_MS + 20_000) / SESSION_HEARTBEAT_MS);

const realSetTimeout = globalThis.setTimeout;
const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function eventLoopTurn(): Promise<void> {
  return new Promise((resolve) => {
    realSetTimeout(resolve, 0);
  });
}

function repoRow(url: string): RepositoryRow {
  return {
    repository_url: url,
    base_branch: 'main',
    bootstrap_enabled: true,
    dev_server: false,
  } as RepositoryRow;
}

function markerOf(
  db: Db,
  issueId: string,
): { status: string; updatedAt: string } | null {
  return (
    db
      .select({ status: stepRuns.status, updatedAt: stepRuns.updated_at })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .get() ?? null
  );
}

function seedIssueWithOneRepo(db: Db, issueId: string): void {
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Клон, который не успевает',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: TaskStatus.completed,
      dev_server_port: null,
      dev_server_pid: null,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(issueRepositories)
    .values({
      id: randomUUID(),
      issue_id: issueId,
      repository_url: SLOW_REPO,
      branch_name: 'main',
      create_mr: false,
      bootstrap_enabled: true,
      dev_server: false,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function hangingCloneService(originalsRoot: string): {
  git: FakeGitService;
  release: (error: Error) => void;
} {
  let rejectTransfer: (error: Error) => void = () => undefined;
  const git = new FakeGitService();
  const ctx = createGitContext(
    () =>
      new Promise((_resolve, reject) => {
        rejectTransfer = reject;
      }),
    300_000,
    1_800_000,
  );
  git.prepare = (input: GitPrepareInput): Promise<GitPrepareResult> =>
    prepareRepos(ctx, originalsRoot, input);
  return { git, release: (error: Error) => rejectTransfer(error) };
}

describe('долгий перенос держит гейт правки репозиториев закрытым', () => {
  it('маркер repos-edited не протухает, пока clone висит дольше SESSION_STALE_MS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-clone-heartbeat-'));
    roots.push(root);
    const db = createDb(':memory:');
    const issueId = randomUUID();
    seedIssueWithOneRepo(db, issueId);

    const { git, release } = hangingCloneService(join(root, 'originals'));
    vi.useFakeTimers();
    const startedAt = Date.now();
    const applying = applyRepositories(
      db,
      { git, sse: new InMemorySseHub(), workspaceRoot: root, local: true },
      { issueId, before: [repoRow(REPO_A)] },
    );

    await eventLoopTurn();
    const open = markerOf(db, issueId);
    expect(open?.status).toBe(StepRunStatus.pending);
    expect(isSessionStale(open!.updatedAt, Date.now())).toBe(false);

    const stamps: string[] = [];
    for (let tick = 0; tick < TICKS_PAST_STALE; tick += 1) {
      await eventLoopTurn();
      await vi.advanceTimersByTimeAsync(SESSION_HEARTBEAT_MS);
      const marker = markerOf(db, issueId);
      expect(marker?.status).toBe(StepRunStatus.pending);
      expect(isSessionStale(marker!.updatedAt, Date.now())).toBe(false);
      stamps.push(marker!.updatedAt);
    }

    expect(Date.now() - startedAt).toBeGreaterThan(SESSION_STALE_MS);
    expect(new Set(stamps).size).toBe(TICKS_PAST_STALE);

    release(
      Object.assign(new Error('Command failed: git clone --bare'), {
        killed: true,
        signal: 'SIGTERM',
      }),
    );
    await eventLoopTurn();
    await applying;

    expect(markerOf(db, issueId)?.status).toBe(StepRunStatus.failed);
  });

  it('без heartbeat тот же перенос открывает гейт до окончания клона', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-clone-stale-'));
    roots.push(root);
    const db = createDb(':memory:');
    const issueId = randomUUID();
    seedIssueWithOneRepo(db, issueId);

    const git = new FakeGitService();
    git.prepare = () => new Promise(() => undefined);
    vi.useFakeTimers();

    const applying = applyRepositories(
      db,
      { git, sse: new InMemorySseHub(), workspaceRoot: root, local: true },
      { issueId, before: [repoRow(REPO_A)] },
    );
    applying.catch(() => undefined);

    await eventLoopTurn();
    expect(markerOf(db, issueId)?.status).toBe(StepRunStatus.pending);

    await vi.advanceTimersByTimeAsync(SESSION_STALE_MS + 20_000);
    const marker = markerOf(db, issueId);
    expect(marker?.status).toBe(StepRunStatus.pending);
    expect(isSessionStale(marker!.updatedAt, Date.now())).toBe(true);
  });
});

function hangingInstallService(forwardProgress: boolean): {
  git: FakeGitService;
  release: (error: Error) => void;
} {
  let rejectInstall: (error: Error) => void = () => undefined;
  const ctx = createGitContext(
    () =>
      new Promise((_resolve, reject) => {
        rejectInstall = reject;
      }),
    300_000,
    1_800_000,
  );
  const git = new FakeGitService();
  git.installDependencies = forwardProgress
    ? (paths, onRepoProgress) => installDependencies(ctx, paths, onRepoProgress)
    : (paths) => installDependencies(ctx, paths);
  return { git, release: (error: Error) => rejectInstall(error) };
}

function checkoutWithLockfile(root: string, issueId: string): void {
  const dir = join(root, issueId, extractRepoNameFromUrl(SLOW_REPO));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package-lock.json'), '{}');
}

describe('долгая установка зависимостей держит гейт правки закрытым', () => {
  it('маркер repos-edited не протухает, пока install висит дольше SESSION_STALE_MS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-install-heartbeat-'));
    roots.push(root);
    const db = createDb(':memory:');
    const issueId = randomUUID();
    seedIssueWithOneRepo(db, issueId);
    checkoutWithLockfile(root, issueId);

    const { git, release } = hangingInstallService(true);
    vi.useFakeTimers();
    const startedAt = Date.now();
    const applying = applyRepositories(
      db,
      { git, sse: new InMemorySseHub(), workspaceRoot: root, local: true },
      { issueId, before: [repoRow(REPO_A)] },
    );

    await eventLoopTurn();
    const open = markerOf(db, issueId);
    expect(open?.status).toBe(StepRunStatus.pending);

    const stamps: string[] = [];
    for (let tick = 0; tick < TICKS_PAST_STALE; tick += 1) {
      await eventLoopTurn();
      await vi.advanceTimersByTimeAsync(SESSION_HEARTBEAT_MS);
      const marker = markerOf(db, issueId);
      expect(marker?.status).toBe(StepRunStatus.pending);
      expect(isSessionStale(marker!.updatedAt, Date.now())).toBe(false);
      stamps.push(marker!.updatedAt);
    }

    expect(Date.now() - startedAt).toBeGreaterThan(SESSION_STALE_MS);
    expect(new Set(stamps).size).toBeGreaterThan(1);

    release(new Error('npm ci killed'));
    await eventLoopTurn();
    await applying.catch(() => undefined);

    expect(markerOf(db, issueId)?.status).toBe(StepRunStatus.failed);
  });

  it('install без прогресса открывает гейт до конца установки', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-install-stale-'));
    roots.push(root);
    const db = createDb(':memory:');
    const issueId = randomUUID();
    seedIssueWithOneRepo(db, issueId);
    checkoutWithLockfile(root, issueId);

    const { git } = hangingInstallService(false);
    vi.useFakeTimers();
    const applying = applyRepositories(
      db,
      { git, sse: new InMemorySseHub(), workspaceRoot: root, local: true },
      { issueId, before: [repoRow(REPO_A)] },
    );
    applying.catch(() => undefined);

    await eventLoopTurn();
    expect(markerOf(db, issueId)?.status).toBe(StepRunStatus.pending);

    await vi.advanceTimersByTimeAsync(SESSION_STALE_MS + 20_000);
    const marker = markerOf(db, issueId);
    expect(marker?.status).toBe(StepRunStatus.pending);
    expect(isSessionStale(marker!.updatedAt, Date.now())).toBe(true);
  });

  it('apply передаёт в install тот же прогресс-колбэк, что трогает маркер', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-install-reporter-'));
    roots.push(root);
    const db = createDb(':memory:');
    const issueId = randomUUID();
    seedIssueWithOneRepo(db, issueId);

    const git = new FakeGitService();
    await applyRepositories(
      db,
      { git, sse: new InMemorySseHub(), workspaceRoot: root, local: true },
      { issueId, before: [repoRow(REPO_A)] },
    );

    expect(git.installsReported).toEqual([expect.any(Function)]);
  });
});
