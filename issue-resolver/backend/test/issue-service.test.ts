import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { TaskStatus } from '@issue-resolver/shared';
import type { DesiredResult, SSEEvent } from '@issue-resolver/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { DDL } from '../src/db/ddl';
import { runMigrations } from '../src/db/migrations';
import * as schema from '../src/db/schema';
import { issueRepositories, issues, iterations } from '../src/db/schema';
import { toIssue } from '../src/issues/mapper';
import { FakeContainerController } from '../src/docker/controller';
import { createIssueService, type IssueService } from '../src/issues/service';
import { InMemorySseHub } from '../src/sse/hub';
import {
  DEFAULT_WORKSPACE_ROOT,
  iterationResultDirFor,
} from '../src/workspace/paths';

const service: IssueService = createIssueService();

const tempRoots: string[] = [];

afterAll(() => {
  for (const child of liveProcesses.splice(0)) {
    child.kill('SIGKILL');
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const liveProcesses: ChildProcess[] = [];

function liveDevServerPid(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
    stdio: 'ignore',
  });
  if (child.pid === undefined) {
    throw new Error('live child was not spawned');
  }
  liveProcesses.push(child);
  return child.pid;
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'issue-service-'));
  tempRoots.push(root);
  return root;
}

function newDb(): Db {
  return createDb(':memory:');
}

interface MakeConfigResult {
  config: ReturnType<IssueService['resolveConfig']>;
  container: FakeContainerController;
  sse: InMemorySseHub;
}

function makeConfig(workspaceRoot: string): MakeConfigResult {
  const container = new FakeContainerController();
  const sse = new InMemorySseHub();
  const config = service.resolveConfig({ workspaceRoot, container, sse });
  return { config, container, sse };
}

interface SeedIssueOptions {
  id?: string;
  title?: string;
  description?: string;
  desired_result?: DesiredResult;
  jira_issue_url?: string | null;
  source?: string | null;
  dev_server_port?: number | null;
  dev_server_pid?: number | null;
  status?: TaskStatus;
  created_at?: string;
}

function seedIssue(db: Db, opts: SeedIssueOptions = {}): string {
  const id = opts.id ?? randomUUID();
  const created = opts.created_at ?? new Date().toISOString();
  db.insert(issues)
    .values({
      id,
      title: opts.title ?? 'Test issue',
      description: opts.description ?? '',
      desired_result: opts.desired_result ?? 'md',
      jira_issue_url: opts.jira_issue_url ?? null,
      source: opts.source ?? null,
      dev_server_port: opts.dev_server_port ?? null,
      dev_server_pid: opts.dev_server_pid ?? null,
      pipeline_steps: ['resolve'],
      status: opts.status ?? 'pending',
      created_at: created,
      updated_at: created,
    })
    .run();
  return id;
}

interface SeedIterationOptions {
  id?: string;
  number?: number;
  status?: TaskStatus;
}

function seedIteration(
  db: Db,
  issueId: string,
  opts: SeedIterationOptions = {},
): string {
  const id = opts.id ?? randomUUID();
  const now = new Date().toISOString();
  db.insert(iterations)
    .values({
      id,
      issue_id: issueId,
      number: opts.number ?? 1,
      context: '',
      review_context: '',
      is_review_need: false,
      steps: ['resolve'],
      status: opts.status ?? 'completed',
      created_at: now,
      updated_at: now,
    })
    .run();
  return id;
}

function parseTarNames(buf: Buffer): string[] {
  const names: string[] = [];
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const block = buf.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) {
      break;
    }
    const rawName = block
      .subarray(0, 100)
      .toString('utf8')
      .replace(/\0.*$/, '');
    const prefix = block
      .subarray(345, 500)
      .toString('utf8')
      .replace(/\0.*$/, '');
    const size = parseInt(
      block.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() ||
        '0',
      8,
    );
    names.push(prefix ? `${prefix}/${rawName}` : rawName);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

describe('resolveConfig', () => {
  it('берёт workspaceRoot из deps', () => {
    const container = new FakeContainerController();
    const sse = new InMemorySseHub();

    const config = service.resolveConfig({
      workspaceRoot: '/custom/root',
      container,
      sse,
    });

    expect(config).toEqual({
      workspaceRoot: '/custom/root',
      container,
      sse,
    });
  });

  it('подставляет DEFAULT_WORKSPACE_ROOT, если workspaceRoot не задан', () => {
    const config = service.resolveConfig({
      container: new FakeContainerController(),
      sse: new InMemorySseHub(),
    });

    expect(config.workspaceRoot).toBe(DEFAULT_WORKSPACE_ROOT);
  });
});

describe('listIssues', () => {
  it('пустая БД → []', () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());

    expect(service.listIssues(db, config)).toEqual([]);
  });

  it('одна задача → [Issue] со всеми полями', () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const id = seedIssue(db, {
      title: 'Hello',
      description: 'world',
      desired_result: 'html',
      status: TaskStatus.pending,
    });

    const list = service.listIssues(db, config);

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id,
      title: 'Hello',
      description: 'world',
      desired_result: 'html',
      status: 'pending',
      repositories: [],
    });
    expect(list[0]!.workspace_missing).toBe(false);
  });

  it('сортирует по created_at DESC', () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const older = seedIssue(db, {
      title: 'older',
      created_at: '2024-01-01T00:00:00.000Z',
    });
    const newer = seedIssue(db, {
      title: 'newer',
      created_at: '2024-06-01T00:00:00.000Z',
    });
    const middle = seedIssue(db, {
      title: 'middle',
      created_at: '2024-03-01T00:00:00.000Z',
    });

    expect(service.listIssues(db, config).map((issue) => issue.id)).toEqual([
      newer,
      middle,
      older,
    ]);
  });
});

describe('getIssue', () => {
  it('найденная задача → Issue со всеми полями', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {
      title: 'Full',
      description: 'desc',
      desired_result: 'html',
      jira_issue_url: 'https://jira.example/browse/ABC-1',
      source: 'jira',
      dev_server_port: 5101,
      dev_server_pid: liveDevServerPid(),
      status: TaskStatus.pending,
    });
    const now = new Date().toISOString();
    db.insert(issueRepositories)
      .values({
        id: randomUUID(),
        issue_id: id,
        repository_url: 'https://github.com/acme/app.git',
        branch_name: 'main',
        create_mr: true,
        bootstrap_enabled: false,
        created_at: now,
        updated_at: now,
      })
      .run();
    const iterationId = seedIteration(db, id, { status: TaskStatus.completed });

    const found = service.getIssue(db, config, id);

    expect(found).toMatchObject({
      id,
      title: 'Full',
      description: 'desc',
      desired_result: 'html',
      jira_issue_url: 'https://jira.example/browse/ABC-1',
      source: 'jira',
      dev_server_port: 5101,
      pipeline_steps: ['resolve'],
      status: 'completed',
      workspace_missing: true,
    });
    expect(found!.repositories).toHaveLength(1);
    expect(found!.repositories[0]).toMatchObject({
      repository_url: 'https://github.com/acme/app.git',
      branch_name: 'main',
      create_mr: true,
      bootstrap_enabled: false,
    });
    expect(iterationId).toBeTruthy();
  });

  it('не найдена → null', () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());

    expect(service.getIssue(db, config, 'missing')).toBeNull();
  });
});

describe('getResultArtifact', () => {
  it('нет завершённой итерации → null', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const id = seedIssue(db);
    seedIteration(db, id, { status: TaskStatus.pending });

    expect(await service.getResultArtifact(db, config, id)).toBeNull();
  });

  it('задача не найдена → null', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());

    expect(await service.getResultArtifact(db, config, 'missing')).toBeNull();
  });

  it('нет файла результата → null', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const id = seedIssue(db, { desired_result: 'md' });
    seedIteration(db, id, { status: TaskStatus.completed });

    expect(await service.getResultArtifact(db, config, id)).toBeNull();
  });

  it('читает report.md завершённой итерации', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, { desired_result: 'md' });
    const iterationId = seedIteration(db, id, { status: TaskStatus.completed });
    const dir = iterationResultDirFor(root, id, iterationId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'report.md'), '# Result\n');

    const result = await service.getResultArtifact(db, config, id);

    expect(result).toMatchObject({
      path: join(dir, 'report.md'),
      contentType: 'text/markdown',
      filename: 'report.md',
      source: 'iteration-snapshot',
      mtime: expect.any(String),
    });
    expect(readFileSync(result?.path ?? '', 'utf8')).toBe('# Result\n');
  });

  it('читает report.html при desired_result=html', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, { desired_result: 'html' });
    const iterationId = seedIteration(db, id, { status: TaskStatus.completed });
    const dir = iterationResultDirFor(root, id, iterationId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'report.html'), '<h1>done</h1>');

    const result = await service.getResultArtifact(db, config, id);

    expect(result).toMatchObject({
      path: join(dir, 'report.html'),
      contentType: 'text/html',
      filename: 'report.html',
      source: 'iteration-snapshot',
      mtime: expect.any(String),
    });
    expect(readFileSync(result?.path ?? '', 'utf8')).toBe('<h1>done</h1>');
  });

  it('корень имеет приоритет над снапшотом → source=root', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, { desired_result: 'html' });
    const iterationId = seedIteration(db, id, { status: TaskStatus.completed });
    const iterDir = iterationResultDirFor(root, id, iterationId);
    mkdirSync(iterDir, { recursive: true });
    writeFileSync(join(iterDir, 'report.html'), '<h1>OLD</h1>');
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, 'report.html'), '<h1>NEW</h1>');

    const result = await service.getResultArtifact(db, config, id);

    expect(result).toMatchObject({
      path: join(root, id, 'report.html'),
      source: 'root',
    });
    expect(readFileSync(result?.path ?? '', 'utf8')).toBe('<h1>NEW</h1>');
  });
});

describe('getResultFiles', () => {
  it('возвращает файлы, пропуская служебные каталоги и артефакт', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, { desired_result: 'md' });
    const iterationId = seedIteration(db, id, { status: TaskStatus.completed });
    const dir = join(root, id);
    mkdirSync(join(dir, '.iteration-results', iterationId), {
      recursive: true,
    });
    mkdirSync(join(dir, 'attachments'), { recursive: true });
    mkdirSync(join(dir, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<h1>hi</h1>');
    writeFileSync(join(dir, 'styles.css'), 'body{}');
    writeFileSync(join(dir, 'report.md'), '# result');
    writeFileSync(join(dir, '.issue-step-result.json'), '{}');
    writeFileSync(join(dir, 'attachments', 'a.txt'), 'a');
    writeFileSync(join(dir, 'nested', 'deep', 'leaf.txt'), 'leaf');
    writeFileSync(
      join(dir, '.iteration-results', iterationId, 'report.md'),
      '# snapshot',
    );

    const files = await service.getResultFiles(db, config, id);

    expect(files).not.toBeNull();
    expect(files!.map((file) => file.rel_path)).toEqual([
      'index.html',
      'nested/deep/leaf.txt',
      'styles.css',
    ]);
    expect(files!.map((file) => file.mime_type)).toEqual([
      'text/html',
      'text/plain',
      'text/css',
    ]);
  });

  it('задача не найдена → null', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());

    expect(await service.getResultFiles(db, config, 'missing')).toBeNull();
  });

  it('нет завершённой итерации → null', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const id = seedIssue(db);

    expect(await service.getResultFiles(db, config, id)).toBeNull();
  });
});

describe('getResultArchive', () => {
  it('возвращает gzip-буфер с файлами задачи и артефактом', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, { desired_result: 'md' });
    const iterationId = seedIteration(db, id, { status: TaskStatus.completed });
    const dir = join(root, id);
    const resultDir = iterationResultDirFor(root, id, iterationId);
    mkdirSync(resultDir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<h1>hi</h1>');
    writeFileSync(join(dir, 'report.md'), '# workspace report');
    writeFileSync(join(resultDir, 'report.md'), '# snapshot report');

    const buf = await service.getResultArchive(db, config, id);

    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(0);
    const names = parseTarNames(gunzipSync(buf));
    expect(names).toEqual(['index.html', 'report.md']);
  });

  it('задача не найдена → бросает issue not found', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());

    await expect(
      service.getResultArchive(db, config, 'missing'),
    ).rejects.toThrow('issue not found');
  });

  it('нет завершённой итерации → бросает result not found', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const id = seedIssue(db);
    seedIteration(db, id, { status: TaskStatus.pending });

    await expect(service.getResultArchive(db, config, id)).rejects.toThrow(
      'result not found',
    );
  });

  it('нет файлов → бросает result not found', async () => {
    const db = newDb();
    const { config } = makeConfig(makeRoot());
    const id = seedIssue(db);
    seedIteration(db, id, { status: TaskStatus.completed });

    await expect(service.getResultArchive(db, config, id)).rejects.toThrow(
      'result not found',
    );
  });
});

describe('deleteIssue', () => {
  it('удаляет запись, контейнер и папку, публикуя SSE-фазы по порядку', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config, container, sse } = makeConfig(root);
    const id = seedIssue(db);
    const issueDir = join(root, id);
    mkdirSync(issueDir, { recursive: true });
    writeFileSync(join(issueDir, 'work.txt'), 'artifact');

    const events: SSEEvent[] = [];
    sse.subscribeByIssue(id, (event) => events.push(event));
    const removeSpy = vi.spyOn(container, 'remove');

    await service.deleteIssue(db, config, id);

    expect(db.select().from(issues).all()).toHaveLength(0);
    expect(removeSpy).toHaveBeenCalledWith(`issue-resolver-${id}`);
    expect(existsSync(issueDir)).toBe(false);

    const phases = events
      .filter((event) => event.type === 'issue_deleting')
      .map(
        (event) => (JSON.parse(event.data) as { phase: string }).phase,
      );
    expect(phases).toEqual([
      'stopping_processes',
      'removing_db_record',
      'removing_container',
      'removing_workspace',
    ]);

    const last = events[events.length - 1]!;
    expect(last.type).toBe('issue_deleted');
    expect(last.issueId).toBe(id);
    expect(JSON.parse(last.data)).toEqual({ issueId: id });
  });

  it('не трогает контейнер и папку, если удаление из БД упало', async () => {
    const db = newDb();
    const root = makeRoot();
    const { config, container, sse } = makeConfig(root);
    const id = seedIssue(db);
    const issueDir = join(root, id);
    mkdirSync(issueDir, { recursive: true });
    writeFileSync(join(issueDir, 'work.txt'), 'artifact');

    const events: SSEEvent[] = [];
    sse.subscribeByIssue(id, (event) => events.push(event));
    const removeSpy = vi.spyOn(container, 'remove');
    const deleteSpy = vi.spyOn(db, 'delete').mockImplementation(() => {
      throw new Error('db delete failed');
    });

    await service.deleteIssue(db, config, id);

    const phases = events
      .filter((event) => event.type === 'issue_deleting')
      .map(
        (event) => (JSON.parse(event.data) as { phase: string }).phase,
      );
    expect(phases).toEqual([
      'stopping_processes',
      'removing_db_record',
      'error',
    ]);
    const errorEvent = events.find(
      (event) =>
        event.type === 'issue_deleting' &&
        (JSON.parse(event.data) as { phase: string }).phase === 'error',
    );
    expect(JSON.parse(errorEvent!.data)).toMatchObject({
      phase: 'error',
      message: 'db delete failed',
    });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(existsSync(issueDir)).toBe(true);
    expect(events.some((event) => event.type === 'issue_deleted')).toBe(false);

    deleteSpy.mockRestore();
  });
});

describe('workspace_missing — отсутствие чекаута у сохранённой репы', () => {
  const APP_URL = 'https://github.com/acme/app.git';
  const LIB_URL = 'https://github.com/acme/lib.git';

  function seedRepo(
    db: Db,
    issueId: string,
    url: string,
    instructions?: string,
    role?: { bootstrap_enabled?: boolean; create_mr?: boolean },
  ): void {
    const now = new Date().toISOString();
    db.insert(issueRepositories)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        repository_url: url,
        branch_name: 'main',
        create_mr: role?.create_mr === true,
        bootstrap_enabled: role?.bootstrap_enabled === true,
        dev_server: false,
        run_instructions: instructions ?? null,
        created_at: now,
        updated_at: now,
      })
      .run();
  }

  function shallowNested(root: string, issueId: string, url: string): string {
    const nested = join(root, issueId, 'reference', 'acme-app');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(
      join(nested, '.git', 'config'),
      `[remote "origin"]\n\turl = ${url}\n`,
    );
    writeFileSync(join(nested, '.git', 'shallow'), '534caad000000000000000000000000000000000\n');
    return nested;
  }

  function checkoutOf(root: string, issueId: string, url: string): void {
    const dir = url.replace(/\/+$/, '').replace(/\.git$/, '').split(/[\\/]/).pop();
    mkdirSync(join(root, issueId, dir!, '.git'), { recursive: true });
  }

  it('каталог задачи создан, чекаута нет — флаг true', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL);
    mkdirSync(join(root, id), { recursive: true });

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(true);
  });

  it('чекауты всех сохранённых реп на месте — флаг false', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL);
    seedRepo(db, id, LIB_URL);
    mkdirSync(join(root, id), { recursive: true });
    checkoutOf(root, id, APP_URL);
    checkoutOf(root, id, LIB_URL);

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(false);
  });

  it('клон под другим именем — чекаут этой репы, флаг false', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL, undefined, { bootstrap_enabled: false });
    const nested = join(root, id, 'reference', 'acme-app');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(
      join(nested, '.git', 'config'),
      `[remote "origin"]\n\turl = ${APP_URL}\n`,
    );

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(false);
  });

  it('клон под другим именем чужой репы — флаг true', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL);
    const nested = join(root, id, 'reference', 'acme-app');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(
      join(nested, '.git', 'config'),
      `[remote "origin"]\n\turl = ${LIB_URL}\n`,
    );

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(true);
  });

  it('ни одной сохранённой репы — флаг false и без каталога, и с каталогом', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const absent = seedIssue(db, { title: 'no-dir' });
    const present = seedIssue(db, { title: 'with-dir' });
    mkdirSync(join(root, present), { recursive: true });

    expect(service.getIssue(db, config, absent)!.workspace_missing).toBe(false);
    expect(service.getIssue(db, config, present)!.workspace_missing).toBe(false);
  });

  it('shallow-клон reference-репы — флаг false, тот же флаг для build-репы — true', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const reference = seedIssue(db, { title: 'reference-only' });
    const build = seedIssue(db, { title: 'buildable' });
    seedRepo(db, reference, APP_URL, undefined, { bootstrap_enabled: false });
    seedRepo(db, build, APP_URL, undefined, { bootstrap_enabled: true });
    shallowNested(root, reference, APP_URL);
    shallowNested(root, build, APP_URL);

    expect(service.getIssue(db, config, reference)!.workspace_missing).toBe(false);
    expect(service.getIssue(db, config, build)!.workspace_missing).toBe(true);
  });

  it('create_mr без bootstrap тоже ждёт полный клон', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL, undefined, {
      bootstrap_enabled: false,
      create_mr: true,
    });
    const nested = shallowNested(root, id, APP_URL);

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(true);

    rmSync(join(nested, '.git', 'shallow'), { force: true });

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(false);
  });

  it('частичная передача: одна репа склонирована, вторая нет — флаг true', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL);
    seedRepo(db, id, LIB_URL);
    mkdirSync(join(root, id), { recursive: true });
    checkoutOf(root, id, APP_URL);

    expect(service.getIssue(db, config, id)!.workspace_missing).toBe(true);
  });

  it('список задач несёт тот же флаг, что и одна задача', () => {
    const db = newDb();
    const root = makeRoot();
    const { config } = makeConfig(root);
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL);
    mkdirSync(join(root, id), { recursive: true });

    const listed = service.listIssues(db, config);

    expect(listed.map((issue) => issue.workspace_missing)).toEqual([true]);
    expect(listed[0]!.workspace_missing).toBe(
      service.getIssue(db, config, id)!.workspace_missing,
    );
  });

  it('mapper читает issue_repositories узко: без run_instructions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'issue-service-trace-'));
    const trace: string[] = [];
    const sqlite = new Database(join(dir, 'trace.db'), {
      verbose: (message?: unknown) => {
        trace.push(String(message));
      },
    });
    sqlite.pragma('foreign_keys = ON');
    sqlite.exec(DDL);
    runMigrations(sqlite);
    const db = drizzle(sqlite, { schema });
    const root = makeRoot();
    const id = seedIssue(db, {});
    seedRepo(db, id, APP_URL, `# Run\n${'x'.repeat(200_000)}`);
    const row = db.select().from(issues).where(eq(issues.id, id)).get()!;

    const mark = trace.length;
    const mapped = toIssue(db, row, root);
    const reads = trace
      .slice(mark)
      .filter((statement) => /from "issue_repositories"/i.test(statement));

    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toContain('run_instructions');
    expect(mapped.repositories).toHaveLength(1);
    expect(mapped.workspace_missing).toBe(true);

    rmSync(dir, { recursive: true, force: true });
  });
});