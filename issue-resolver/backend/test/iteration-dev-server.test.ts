import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type {
  IterationRunDeps,
  RunIssueIterationInput,
} from '../src/workflow/run-iteration.service';
import { restartDevServerForIteration } from '../src/workflow/iteration-dev-server';
import { isProcessAlive } from '../src/workflow/dev-server';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issueRepositories, issues, stepRuns } from '../src/db/schema';
import {
  allocateDevPort,
  isDevPortFree,
  PORT_RANGE_END,
  PORT_RANGE_START,
  releaseIssueDevPorts,
  reserveDevPort,
  resetPortAllocator,
} from '../src/port-allocator';
import { DEV_SERVER_RESTART_CONTEXT } from '../src/workflow/iteration-dev-server';
import {
  statementsWriting,
  tracedDb,
} from './fixtures/traced-db';
import { InMemorySseHub } from '../src/sse/hub';
import {
  PipelineStep,
  StepRunStatus,
  WorkspaceProgressStatus,
} from '@issue-resolver/shared';
import type { SSEEvent } from '@issue-resolver/shared';

const REPO_URL = 'https://example.com/acme/app.git';
const LIB_URL = 'https://example.com/acme/lib.git';
const NOW = '2026-06-01T00:00:00.000Z';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-dev-restart-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await drainChildren();
  await drainListeners();
  killRecordedDevServers();
  resetPortAllocator();
  expect(await portsStillBusy()).toEqual([]);
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function seedIssue(
  db: Db,
  root: string,
  patch?: Partial<typeof issues.$inferInsert>,
): { issueId: string; repoDir: string } {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Dev server restart',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
      ...patch,
    })
    .run();
  return { issueId, repoDir: join(root, issueId, 'app') };
}

function seedRepositoryRow(
  db: Db,
  issueId: string,
  row: {
    repository_url?: string;
    bootstrap_enabled?: boolean;
    dev_server?: boolean;
  } = {},
): void {
  db.insert(issueRepositories)
    .values({
      id: randomUUID(),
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
}

function makeClonedRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(repoDir, '.git'), { recursive: true });
}

function writeDevServerScript(repoDir: string, body: string): void {
  const scriptPath = join(repoDir, 'DEV_SERVER.sh');
  writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`);
  chmodSync(scriptPath, 0o755);
}

async function spawnDetachedSleeper(cwd: string): Promise<number> {
  const child = trackChild(
    spawn('sleep', ['30'], {
      cwd,
      detached: true,
      stdio: 'ignore',
    }),
  );
  child.unref();
  const pid = child.pid ?? 0;
  const deadline = Date.now() + 2000;
  while (!existsSync(`/proc/${pid}/cwd`) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return pid;
}

function killGroup(pid: number): void {
  if (pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      void error;
    }
  }
}

const trackedChildren = new Map<number, ChildProcess>();
const trackedListeners: Server[] = [];
const portsFreeAtStart: number[] = [];
const PORT_WINDOW_SIZE = 20;

function trackChild<T extends ChildProcess>(child: T): T {
  const pid = child.pid ?? 0;
  if (pid > 0) {
    trackedChildren.set(pid, child);
    child.once('exit', () => trackedChildren.delete(pid));
  }
  return child;
}

function trackListener<T extends Server>(server: T): T {
  trackedListeners.push(server);
  return server;
}

async function drainChildren(): Promise<void> {
  await Promise.all(
    [...trackedChildren.values()].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 1000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          killGroup(child.pid ?? 0);
        }),
    ),
  );
  trackedChildren.clear();
}

async function drainListeners(): Promise<void> {
  await Promise.all(
    trackedListeners.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    ),
  );
}

function pidFilesUnder(dir: string): string[] {
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...pidFilesUnder(path));
    else if (entry.name === '.dev-server.pid') found.push(path);
  }
  return found;
}

function killRecordedDevServers(): void {
  for (const root of roots) {
    for (const file of pidFilesUnder(root)) {
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) killGroup(pid);
    }
  }
}

async function portsStillBusy(deadlineMs = 2000): Promise<number[]> {
  const deadline = Date.now() + deadlineMs;
  let busy: number[] = [];
  for (;;) {
    busy = [];
    for (const port of portsFreeAtStart) {
      if (!(await isDevPortFree(port))) busy.push(port);
    }
    if (busy.length === 0 || Date.now() >= deadline) return busy;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  portsFreeAtStart.push(...(await freePortsInWindow()));
});

async function freePortsInWindow(): Promise<number[]> {
  const free: number[] = [];
  for (let index = 0; index < PORT_WINDOW_SIZE; index += 1) {
    const port = PORT_RANGE_START + index;
    if (await isDevPortFree(port)) free.push(port);
  }
  return free;
}

function zombieChildPid(): number | null {
  if (!existsSync('/proc')) return null;
  const child = trackChild(spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' }));
  const pid = child.pid ?? 0;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 1).trim().charAt(0) === 'Z') {
        return pid;
      }
    } catch {
    }
  }
  return null;
}

function runInput(issueId: string): RunIssueIterationInput {
  return {
    issue: { id: issueId, title: 'Dev server restart', pipelineSteps: ['resolve'] },
    iteration: {
      id: randomUUID(),
      issueId,
      number: 2,
      context: '',
      steps: ['resolve'],
    },
    repositories: [],
    repoWorkspaces: [],
  };
}

async function restart(
  db: Db,
  root: string,
  issueId: string,
): Promise<SSEEvent[]> {
  const published: SSEEvent[] = [];
  const hub = new InMemorySseHub();
  hub.subscribeByIssue(issueId, (event) => published.push(event));
  const deps = { workspaceRoot: root } as IterationRunDeps;
  deps.sse = hub;
  await restartDevServerForIteration(db, deps, runInput(issueId));
  return published;
}

function devServerProgress(
  events: SSEEvent[],
  status: WorkspaceProgressStatus,
): Array<Record<string, unknown>> {
  return events
    .filter((event) => event.type === 'workspace_progress')
    .map((event) => JSON.parse(event.data) as Record<string, unknown>)
    .filter((data) => data.step === 'dev_server' && data.status === status);
}

function devServerWarnings(events: SSEEvent[]): Array<Record<string, unknown>> {
  return devServerProgress(events, WorkspaceProgressStatus.warning);
}

async function occupyDevPortWindow(): Promise<void> {
  for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port += 1) {
    await reserveDevPort(`window-squatter-${port}`, port, []);
  }
}

function restartFailures(db: Db): Array<typeof stepRuns.$inferSelect> {
  return db
    .select()
    .from(stepRuns)
    .where(eq(stepRuns.context, DEV_SERVER_RESTART_CONTEXT))
    .all();
}

function issueRow(db: Db, issueId: string): typeof issues.$inferSelect | undefined {
  return db.select().from(issues).where(eq(issues.id, issueId)).get();
}

async function waitForFile(path: string): Promise<boolean> {
  const deadline = Date.now() + 20000;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return existsSync(path);
}

async function readMarker(marker: string): Promise<string> {
  const deadline = Date.now() + 20000;
  for (;;) {
    if (existsSync(marker)) {
      const content = readFileSync(marker, 'utf8').trim();
      if (content !== '') return content;
    }
    if (Date.now() > deadline) return '';
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('restartDevServerForIteration — точка входа из issue_repositories.dev_server', () => {
  it('без точки входа гасит сохранённый процесс и обнуляет колонки', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: false });
    const pid = await spawnDetachedSleeper(repoDir);
    db.update(issues)
      .set({ dev_server_port: 5288, dev_server_pid: pid })
      .where(eq(issues.id, issueId))
      .run();

    await restart(db, root, issueId);

    expect(isProcessAlive(pid)).toBe(false);
    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBeNull();
    expect(row?.dev_server_pid).toBeNull();
  });

  it('без точки входа снимает процесс, оставленный только в pid-файле', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: false });
    const orphan = await spawnDetachedSleeper(repoDir);
    writeFileSync(join(repoDir, '.dev-server.pid'), `${orphan}\n`);

    await restart(db, root, issueId);

    expect(isProcessAlive(orphan)).toBe(false);
    expect(issueRow(db, issueId)?.dev_server_pid).toBeNull();
  });

  it('точка входа переиспользует сохранённый порт', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: true });
    const stored = await allocateDevPort(issueId, []);
    db.update(issues)
      .set({ dev_server_port: stored, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();
    const marker = join(repoDir, 'port.txt');
    writeDevServerScript(repoDir, `echo "$PORT" > "${marker}"`);

    await restart(db, root, issueId);

    expect(await readMarker(marker)).toBe(String(stored));
    expect(issueRow(db, issueId)?.dev_server_port).toBe(stored);
  });

  it('точка входа берёт новый порт, когда сохранённый занят чужим', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: true });
    const stored = await allocateDevPort(issueId, []);
    const squatter = trackListener(
      createServer((_request, response) => response.end('busy')),
    );
    await new Promise<void>((resolve) => squatter.listen(stored, '127.0.0.1', () => resolve()));
    db.update(issues)
      .set({ dev_server_port: stored, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();
    const marker = join(repoDir, 'port.txt');
    writeDevServerScript(repoDir, `echo "$PORT" > "${marker}"`);

    try {
      await restart(db, root, issueId);
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }

    const port = await readMarker(marker);
    expect(port).not.toBe('');
    expect(port).not.toBe(String(stored));
    expect(issueRow(db, issueId)?.dev_server_port).toBe(Number(port));
  });

  it('точка входа без DEV_SERVER.sh не оставляет висящий порт', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: true });
    const stored = await allocateDevPort(issueId, []);
    db.update(issues)
      .set({ dev_server_port: stored, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();

    const events = await restart(db, root, issueId);

    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBeNull();
    expect(row?.dev_server_pid).toBeNull();

    const warnings = devServerWarnings(events);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].repo).toBe('app');
    expect(String(warnings[0].message)).toContain('DEV_SERVER.sh');

    expect(await allocateDevPort('other-issue', [])).toBe(stored);
  });

  it('невсполняемый DEV_SERVER.sh даёт warning и не оставляет висящий порт', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: true });
    writeDevServerScript(repoDir, 'touch started.txt');
    chmodSync(join(repoDir, 'DEV_SERVER.sh'), 0o644);
    const stored = await allocateDevPort(issueId, []);
    db.update(issues)
      .set({ dev_server_port: stored, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();

    const events = await restart(db, root, issueId);

    expect(existsSync(join(repoDir, 'started.txt'))).toBe(false);
    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBeNull();
    expect(row?.dev_server_pid).toBeNull();

    const warnings = devServerWarnings(events);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].repo).toBe('app');
    expect(String(warnings[0].message)).toContain('не удалось запустить');
    expect(String(warnings[0].message)).not.toContain('не найден');

    expect(await allocateDevPort('other-issue', [])).toBe(stored);
  });

  it('зомби только в .dev-server.pid не обнуляет колонки, мёртвый сохранённый pid — обнуляет', async () => {
    const zombiePid = zombieChildPid();
    if (zombiePid === null) {
      expect(existsSync('/proc')).toBe(false);
      return;
    }

    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: false });
    const stored = await allocateDevPort(issueId, []);
    writeFileSync(join(repoDir, '.dev-server.pid'), `${zombiePid}\n`);
    db.update(issues)
      .set({ dev_server_port: stored, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();

    await restart(db, root, issueId);

    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBe(stored);
    expect(row?.dev_server_pid).toBeNull();
  });
});

describe('isProcessAlive — живой, зомби, несуществующий', () => {
  it('потомок, заблокированный на чтении stdin, жив, после exit — мёртв', async () => {
    const child = trackChild(
      spawn('/bin/sh', ['-c', 'read _'], {
        stdio: ['pipe', 'ignore', 'ignore'],
      }),
    );
    const pid = child.pid ?? 0;
    const deadline = Date.now() + 2000;
    while (!existsSync(`/proc/${pid}`) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(isProcessAlive(pid)).toBe(true);

    child.stdin?.end();
    await new Promise((resolve) => child.once('exit', resolve));
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('зомби-потомок считается мёртвым', () => {
    const zombiePid = zombieChildPid();
    if (zombiePid === null) {
      expect(existsSync('/proc')).toBe(false);
      return;
    }
    expect(isProcessAlive(zombiePid)).toBe(false);
  });

  it('несуществующий и нулевой pid считаются мёртвыми', async () => {
    const child = trackChild(spawn('/bin/sh', ['-c', 'exit 3'], { stdio: 'ignore' }));
    const pid = child.pid ?? 0;
    await new Promise((resolve) => child.once('exit', resolve));

    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });
});

describe('restartDevServerForIteration — старт только точки входа', () => {
  it('перезапуск стартует только точку входа, а не весь bootstrap-список', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    const libDir = join(root, issueId, 'lib');
    makeClonedRepo(repoDir);
    makeClonedRepo(libDir);
    seedRepositoryRow(db, issueId, { dev_server: false });
    seedRepositoryRow(db, issueId, { repository_url: LIB_URL, dev_server: true });
    const skippedMarker = join(repoDir, 'started.txt');
    const marker = join(libDir, 'started.txt');
    writeDevServerScript(repoDir, `touch "${skippedMarker}"`);
    writeDevServerScript(libDir, `touch "${marker}"`);

    await restart(db, root, issueId);

    expect(await waitForFile(marker)).toBe(true);
    expect(existsSync(skippedMarker)).toBe(false);
    const row = issueRow(db, issueId);
    expect(row?.dev_server_pid).not.toBeNull();
    expect(row?.dev_server_port).not.toBeNull();
    if (row?.dev_server_pid) killGroup(row.dev_server_pid);
  });

  it('мёртвый сохранённый pid чистит колонки и не поднимает новый сервер', async () => {
    const zombiePid = zombieChildPid();
    if (zombiePid === null) {
      expect(existsSync('/proc')).toBe(false);
      return;
    }

    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: false });
    const stored = await allocateDevPort(issueId, []);
    writeFileSync(join(repoDir, '.dev-server.pid'), `${zombiePid}\n`);
    db.update(issues)
      .set({ dev_server_port: stored, dev_server_pid: zombiePid })
      .where(eq(issues.id, issueId))
      .run();

    await restart(db, root, issueId);

    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBeNull();
    expect(row?.dev_server_pid).toBeNull();
  });
});

function seedIssueWithPort(db: Db, port: number): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Claimed port',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
      dev_server_port: port,
      dev_server_pid: null,
    })
    .run();
  return issueId;
}

describe('порты, заявленные другими задачами в БД', () => {
  it('перезапуск обходит порт, записанный у другой задачи и ещё не связанный', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: true });
    const free = await freePortsInWindow();

    expect(free.length).toBeGreaterThanOrEqual(2);
    const claimed = free[0];

    expect(await isDevPortFree(claimed)).toBe(true);
    seedIssueWithPort(db, claimed);

    const marker = join(repoDir, 'port.txt');
    writeDevServerScript(repoDir, `echo "$PORT" > "${marker}"`);

    await restart(db, root, issueId);

    const port = await readMarker(marker);

    expect(port).not.toBe('');
    expect(port).not.toBe(String(claimed));
    expect(Number(port)).toBeGreaterThan(claimed);
    expect(issueRow(db, issueId)?.dev_server_port).toBe(Number(port));
  });

  it('перезапуск уводит задачу с порта, записанного ещё и у другой задачи', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const free = await freePortsInWindow();

    expect(free.length).toBeGreaterThanOrEqual(2);
    const claimed = free[0];
    const { issueId, repoDir } = seedIssue(db, root, {
      dev_server_port: claimed,
      dev_server_pid: null,
    });
    makeClonedRepo(repoDir);
    seedRepositoryRow(db, issueId, { dev_server: true });
    seedIssueWithPort(db, claimed);

    const marker = join(repoDir, 'port.txt');
    writeDevServerScript(repoDir, `echo "$PORT" > "${marker}"`);

    await restart(db, root, issueId);

    const port = await readMarker(marker);

    expect(port).not.toBe(String(claimed));
    expect(Number(port)).toBeGreaterThan(claimed);
    expect(issueRow(db, issueId)?.dev_server_port).toBe(Number(port));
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

describe('restartDevServerForIteration — отказ выделения порта', () => {
  it('окно исчерпано: пара обнулена, причина в step_runs, прогон не бросает', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId } = seedIssue(db, root);
    makeClonedRepo(join(root, issueId, 'app'));
    seedRepositoryRow(db, issueId, { dev_server: true });
    const stalePort = await allocateDevPort(issueId, []);
    releaseIssueDevPorts(issueId);
    db.update(issues)
      .set({ dev_server_port: stalePort, dev_server_pid: 999_999 })
      .where(eq(issues.id, issueId))
      .run();

    await occupyDevPortWindow();
    let allocatorMessage = '';
    try {
      await allocateDevPort('window-probe', []);
    } catch (error) {
      allocatorMessage = (error as Error).message;
    }
    expect(allocatorMessage).not.toBe('');

    const events = await restart(db, root, issueId);

    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBeNull();
    expect(row?.dev_server_pid).toBeNull();

    const errors = devServerProgress(events, WorkspaceProgressStatus.error);
    expect(errors).toHaveLength(1);
    expect(String(errors[0].message)).toBe(
      `dev-сервер не перезапущен: ${allocatorMessage}`,
    );

    const failures = restartFailures(db);
    expect(failures).toHaveLength(1);
    expect(failures[0].status).toBe(StepRunStatus.failed);
    expect(failures[0].step).toBe(PipelineStep.devops);
    expect(failures[0].iteration_id).toBeNull();
    expect(String(failures[0].feedback)).toBe(
      `dev-сервер не перезапущен: ${allocatorMessage}`,
    );
  });

  it('окно исчерпано без живого процесса: устаревший порт не остаётся в строке', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId } = seedIssue(db, root);
    makeClonedRepo(join(root, issueId, 'app'));
    seedRepositoryRow(db, issueId, { dev_server: true });
    const stalePort = await allocateDevPort(issueId, []);
    releaseIssueDevPorts(issueId);
    db.update(issues)
      .set({ dev_server_port: stalePort, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();
    await occupyDevPortWindow();

    await restart(db, root, issueId);

    const row = issueRow(db, issueId);
    expect(row?.dev_server_port).toBeNull();
    expect(row?.dev_server_pid).toBeNull();
    expect(restartFailures(db)).toHaveLength(1);
  });

  it('повторный отказ пишет отдельную строку причины, а не затирает первую', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId } = seedIssue(db, root);
    makeClonedRepo(join(root, issueId, 'app'));
    seedRepositoryRow(db, issueId, { dev_server: true });
    await occupyDevPortWindow();

    await restart(db, root, issueId);
    await restart(db, root, issueId);

    const failures = restartFailures(db);
    expect(failures).toHaveLength(2);
    expect(failures.map((run) => run.attempt)).toEqual([1, 2]);
    expect(failures.every((run) => run.status === StepRunStatus.failed)).toBe(
      true,
    );
  });

  it('строка причины рождается уже терминальной: один insert step_runs, ни одного update', async () => {
    const root = tempRoot();
    const trace: string[] = [];
    const db = tracedDb(join(root, 'trace.db'), trace);
    const { issueId } = seedIssue(db, root);
    makeClonedRepo(join(root, issueId, 'app'));
    seedRepositoryRow(db, issueId, { dev_server: true });
    await occupyDevPortWindow();

    const mark = trace.length;
    await restart(db, root, issueId);

    const after = trace.slice(mark);

    expect(statementsWriting(after, 'step_runs', 'INSERT')).toHaveLength(1);
    expect(statementsWriting(after, 'step_runs', 'UPDATE')).toEqual([]);

    const failures = restartFailures(db);

    expect(failures).toHaveLength(1);
    expect(failures[0].status).toBe(StepRunStatus.failed);
    expect(String(failures[0].feedback).length).toBeGreaterThan(0);
  });

  it('успешный рестарт не оставляет строку причины', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const { issueId, repoDir } = seedIssue(db, root);
    makeClonedRepo(repoDir);
    writeDevServerScript(repoDir, 'sleep 30 & echo $! > .dev-server.pid; wait');
    seedRepositoryRow(db, issueId, { dev_server: true });

    const events = await restart(db, root, issueId);
    const row = issueRow(db, issueId);
    if (row?.dev_server_pid) killGroup(row.dev_server_pid);

    expect(devServerWarnings(events)).toHaveLength(0);
    expect(restartFailures(db)).toEqual([]);
  });
});
