import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PipelineStep,
  StepRunStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issueRepositories, iterations, issues, stepRuns } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import type { GitPrepareInput } from '../src/git/types';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import { buildApp } from '../src/app';
import {
  DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE,
  MULTIPLE_DEV_SERVERS_MESSAGE,
} from '../src/validation';
import { DEV_SERVER_RESTART_CONTEXT } from '../src/workflow/iteration-dev-server';

vi.mock('../src/git/ls-remote', () => ({
  RemoteBranchState: { exists: 'exists', missing: 'missing', unknown: 'unknown' },
  remoteBranchState: vi.fn(async () => 'exists'),
}));

import { remoteBranchState } from '../src/git/ls-remote';

function prepareUrls(prepare: GitPrepareInput): string[] {
  return prepare.repositories.map((repo) => repo.repository_url);
}

const ROUTE = '/issue-resolver/api/v1/issues';
const NOW = '2026-06-01T00:00:00.000Z';
const REPO_A = 'https://git.example.com/acme/alpha.git';
const REPO_B = 'https://git.example.com/acme/beta.git';
const REPO_C = 'https://git.example.com/acme/gamma.git';
const ID_A = randomUUID();
const ID_B = randomUUID();

const openApps: Array<{ close: () => Promise<void> }> = [];
const roots: string[] = [];
const children: ChildProcess[] = [];

function livePid(): number {
  const child = spawn('/bin/sh', ['-c', 'read _'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  children.push(child);
  return child.pid ?? 0;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL');
  }
  vi.mocked(remoteBranchState).mockReset();
  vi.mocked(remoteBranchState).mockResolvedValue('exists');
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-repos-route-'));
  roots.push(root);
  return root;
}

function makeApp(db: Db) {
  const git = new FakeGitService();
  const workspaceRoot = tempRoot();
  const app = buildApp(db, {
    container: new FakeContainerController(),
    git,
    pi: new FakePiRunner(),
    mr: new FakeMrClient(),
    control: new InMemoryStepSessionRegistry(),
    sse: new InMemorySseHub(),
    local: true,
    workspaceRoot,
  });
  openApps.push(app);
  return { app, git, workspaceRoot };
}

interface SeedRepository {
  id: string;
  url: string;
  branch?: string;
  bootstrap?: boolean;
  createMr?: boolean;
  devServer?: boolean;
}

function seedIssue(
  db: Db,
  repositories: SeedRepository[],
  status: TaskStatus = TaskStatus.completed,
): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Редактирование репозиториев',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();

  for (const repository of repositories) {
    db.insert(issueRepositories)
      .values({
        id: repository.id,
        issue_id: issueId,
        repository_url: repository.url,
        branch_name: repository.branch ?? 'main',
        create_mr: repository.createMr ?? false,
        bootstrap_enabled: repository.bootstrap ?? true,
        dev_server: repository.devServer ?? false,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
  }

  return issueId;
}

function rowsOf(db: Db, issueId: string) {
  return db
    .select()
    .from(issueRepositories)
    .where(eq(issueRepositories.issue_id, issueId))
    .orderBy(issueRepositories.repository_url)
    .all()
    .map((row) => ({
      repository_url: row.repository_url,
      branch_name: row.branch_name,
      create_mr: !!row.create_mr,
      bootstrap_enabled: !!row.bootstrap_enabled,
      dev_server: !!row.dev_server,
    }));
}

function put(db: Db, issueId: string, repositories: unknown[]) {
  const { app } = makeApp(db);
  return app.inject({
    method: 'PUT',
    url: `${ROUTE}/${issueId}/repositories`,
    payload: { repositories },
  });
}

async function waitFor(probe: () => boolean, attempts = 100): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return probe();
}

function row(id: string, url: string, extra: Record<string, unknown> = {}) {
  return { id, repository_url: url, base_branch: 'main', ...extra };
}

describe('PUT /issues/:id/repositories — валидация и гейты', () => {
  it('несуществующая задача → 404', async () => {
    const db = createDb(':memory:');
    const { app } = makeApp(db);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE}/${randomUUID()}/repositories`,
      payload: { repositories: [row(randomUUID(), REPO_A)] },
    });

    expect(response.statusCode).toBe(404);
  });

  it('пустой список репозиториев → 400', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: randomUUID(), url: REPO_A }]);

    const response = await put(db, issueId, []);

    expect(response.statusCode).toBe(400);
    expect(rowsOf(db, issueId)).toHaveLength(1);
  });

  it('итерация в работе → 409 busy и БД не изменена', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(
      db,
      [{ id: ID_A, url: REPO_A }],
      TaskStatus.running,
    );
    db.insert(iterations)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        number: 1,
        context: 'run',
        steps: ['resolve'],
        status: TaskStatus.running,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();

    const response = await put(db, issueId, [row(ID_A, REPO_A, { base_branch: 'dev' })]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('busy');
    expect(rowsOf(db, issueId)).toEqual([
      {
        repository_url: REPO_A,
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: false,
      },
    ]);
  });

  it('осиротевшая pending-итерация не блокирует правку навсегда', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    db.insert(iterations)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        number: 1,
        context: 'run',
        steps: ['resolve'],
        status: TaskStatus.pending,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, branch_name: 'dev' }),
    ]);
  });

  it('свежая pending-итерация блокирует: гейт читает heartbeat, а не статус задачи', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const fresh = new Date().toISOString();
    db.insert(iterations)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        number: 1,
        context: 'run',
        steps: ['resolve'],
        status: TaskStatus.pending,
        created_at: fresh,
        updated_at: fresh,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('busy');
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, branch_name: 'main' }),
    ]);
  });

  it('pending step_run apply без heartbeat не держит список закрытым', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    db.insert(stepRuns)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        iteration_id: null,
        step: PipelineStep.devops,
        attempt: 1,
        status: StepRunStatus.pending,
        context: 'repos-edited',
        feedback: null,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(200);
  });

  it('осиротевший running devops step_run не держит список закрытым', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    db.insert(stepRuns)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        iteration_id: null,
        step: PipelineStep.devops,
        attempt: 1,
        status: StepRunStatus.running,
        context: 'repos-edited',
        feedback: null,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(200);
  });

  it('итерация running блокирует независимо от свежести: heartbeat есть только у step_runs', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    db.insert(iterations)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        number: 1,
        context: 'run',
        steps: ['resolve'],
        status: TaskStatus.running,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('busy');
  });

  it('свежий pending step_run apply блокирует правку', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const fresh = new Date().toISOString();
    db.insert(stepRuns)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        iteration_id: null,
        step: PipelineStep.devops,
        attempt: 1,
        status: StepRunStatus.pending,
        context: 'repos-edited',
        feedback: null,
        created_at: fresh,
        updated_at: fresh,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('devops_active');
  });

  it('активный step_run devops → 409 devops_active', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    db.insert(stepRuns)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        iteration_id: null,
        step: 'devops',
        attempt: 1,
        status: 'running',
        context: 'manual',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .run();

    const response = await put(db, issueId, [row(ID_A, REPO_A)]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('devops_active');
    expect(response.json().error).toContain('DevOps-прогон уже активен');
  });

  it('failed step_run с причиной рестарта dev-сервера не блокирует правку', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const now = new Date().toISOString();
    db.insert(stepRuns)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        iteration_id: null,
        step: PipelineStep.devops,
        attempt: 1,
        status: StepRunStatus.failed,
        context: DEV_SERVER_RESTART_CONTEXT,
        feedback: 'dev-сервер не перезапущен: Нет свободных dev-портов',
        created_at: now,
        updated_at: now,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, branch_name: 'dev' }),
    ]);
  });

  it('занятая итерация и свежий devops-прогон: первым сообщается busy', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const fresh = new Date().toISOString();
    db.insert(iterations)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        number: 1,
        context: 'run',
        steps: ['resolve'],
        status: TaskStatus.running,
        created_at: fresh,
        updated_at: fresh,
      })
      .run();
    db.insert(stepRuns)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        iteration_id: null,
        step: PipelineStep.devops,
        attempt: 1,
        status: StepRunStatus.pending,
        context: 'repos-edited',
        feedback: null,
        created_at: fresh,
        updated_at: fresh,
      })
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('busy');
    expect(response.json().error).toContain('задача занята прогоном');
  });

  it('точка входа на строке без bootstrap → 400, строки не тронуты', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, bootstrap: false },
      { id: ID_B, url: REPO_B, bootstrap: true },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { dev_server: true }),
      row(ID_B, REPO_B),
    ]);

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe(DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE);
    expect(rowsOf(db, issueId).filter((row) => row.dev_server)).toHaveLength(0);
    expect(rowsOf(db, issueId).map((row) => row.bootstrap_enabled)).toEqual([
      false,
      true,
    ]);
  });

  it('две точки входа → 409 multiple_dev_servers', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A },
      { id: ID_B, url: REPO_B, devServer: true },
    ]);

    const response = await put(
      db,
      issueId,
      [
        row(ID_A, REPO_A, { dev_server: true }),
        row(ID_B, REPO_B, { dev_server: true }),
      ],
    );

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('multiple_dev_servers');
    expect(response.json().error).toBe(MULTIPLE_DEV_SERVERS_MESSAGE);
    expect(rowsOf(db, issueId).filter((r) => r.dev_server)).toHaveLength(1);
  });

  it('дубль url+ветка → 409 duplicate', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: REPO_A, base_branch: 'main' },
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('duplicate');
  });

  it('два url с одним именем каталога → 409 path_collision', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: 'https://other.example.com/team/alpha.git', base_branch: 'main' },
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('path_collision');
  });

  it('несуществующая ветка новой строки → 409 unknown_branch', async () => {
    vi.mocked(remoteBranchState).mockResolvedValue('missing');
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: REPO_B, base_branch: 'release/9' },
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('unknown_branch');
    expect(response.json().error).toContain('release/9');
    expect(rowsOf(db, issueId)).toHaveLength(1);
  });

  it('сохранённая строка со сменой ветки тоже проверяется на удалении', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    await put(db, issueId, [row(ID_A, REPO_A, { base_branch: 'dev' })]);

    expect(vi.mocked(remoteBranchState)).toHaveBeenCalledWith(REPO_A, 'dev');
  });

  it('сохранённая строка без изменений не проверяется на удалении', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    await put(db, issueId, [row(ID_A, REPO_A)]);

    expect(remoteBranchState).not.toHaveBeenCalled();
  });

  it('dev_server без bootstrap → 400', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { dev_server: true, bootstrap_enabled: false }),
    ]);

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('bootstrap');
    expect(rowsOf(db, issueId)[0].dev_server).toBe(false);
  });

  it('выключение bootstrap у точки входа без снятия флага → 400', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A, devServer: true }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { bootstrap_enabled: false }),
    ]);

    expect(response.statusCode).toBe(400);
    expect(rowsOf(db, issueId)).toEqual([
      {
        repository_url: REPO_A,
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: true,
      },
    ]);
  });

  it('точка входа снята + bootstrap выключен → 200', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
      { id: ID_B, url: REPO_B },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { dev_server: false, bootstrap_enabled: false }),
      row(ID_B, REPO_B),
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      {
        repository_url: REPO_A,
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: false,
        dev_server: false,
      },
      {
        repository_url: REPO_B,
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: false,
      },
    ]);
  });

  it('чужой id строки → 400', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [row(randomUUID(), REPO_B)]);

    expect(response.statusCode).toBe(400);
  });

  it('смена repository_url у существующей строки → 400', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [row(ID_A, REPO_B)]);

    expect(response.statusCode).toBe(400);
    expect(rowsOf(db, issueId)[0].repository_url).toBe(REPO_A);
  });
});

  it('тот же URL с другой веткой → 409 path_collision, а не duplicate', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
      { repository_url: REPO_A, base_branch: 'main' },
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('path_collision');
  });

  it('гейт коллизии юзает имя каталога рабочего слоя, а не хвост URL', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: 'https://git.example.com/acme/alpha.GIT', base_branch: 'dev' },
    ]);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('path_collision');
  });

  it('URL без имени репозитория → 400, а не пустой каталог', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: 'https://git.example.com/.git', base_branch: 'main' },
    ]);

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('имя каталога');
  });

describe('PUT /issues/:id/repositories — diff и dev_server', () => {
  it('явный false на новой строке не снимает существующую точку входа', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: REPO_B, base_branch: 'main', dev_server: false },
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, dev_server: true }),
      expect.objectContaining({ repository_url: REPO_B, dev_server: false }),
    ]);
  });

  it('ключ dev_server пропущен у точки входа — флаг сохраняется', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
      { id: ID_B, url: REPO_B },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      row(ID_B, REPO_B, { dev_server: false, base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, dev_server: true }),
      expect.objectContaining({
        repository_url: REPO_B,
        dev_server: false,
        branch_name: 'dev',
      }),
    ]);
  });

  it('явный true на новой строке переносит точку входа', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A),
      { repository_url: REPO_B, base_branch: 'main', dev_server: true },
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, dev_server: false }),
      expect.objectContaining({ repository_url: REPO_B, dev_server: true }),
    ]);
  });

  it('обновляет по id, вставляет новые, удаляет отсутствующие', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A },
      { id: ID_B, url: REPO_B },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
      { repository_url: REPO_C, base_branch: 'main' },
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      {
        repository_url: REPO_A,
        branch_name: 'dev',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: false,
      },
      {
        repository_url: REPO_C,
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: false,
      },
    ]);
  });

  it('create_mr нетронутой строки сохраняется, payload его не сбрасывает', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, createMr: true },
      { id: ID_B, url: REPO_B, createMr: true },
    ]);

    await put(db, issueId, [row(ID_A, REPO_A, { base_branch: 'dev' }), row(ID_B, REPO_B)]);

    expect(rowsOf(db, issueId).map((r) => r.create_mr)).toEqual([true, true]);
  });

  it('dev_server = одна строка, остальные сброшены', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
      { id: ID_B, url: REPO_B },
    ]);

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { dev_server: false }),
      row(ID_B, REPO_B, { dev_server: true }),
    ]);

    expect(response.statusCode).toBe(200);
    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, dev_server: false }),
      expect.objectContaining({ repository_url: REPO_B, dev_server: true }),
    ]);
    const body = response.json();
    expect(body.repositories.map((r: { id: string }) => r.id).sort()).toEqual(
      [ID_A, ID_B].sort(),
    );
  });

  it('ноль точек входа допустим и снимает флаг со всех', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
      { id: ID_B, url: REPO_B },
    ]);

    await put(db, issueId, [
      row(ID_A, REPO_A, { dev_server: false }),
      row(ID_B, REPO_B, { dev_server: false }),
    ]);

    expect(rowsOf(db, issueId).filter((r) => r.dev_server)).toEqual([]);
  });

  it('payload без dev_server сохраняет выбранную точку входа', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A },
      { id: ID_B, url: REPO_B, devServer: true },
    ]);

    await put(db, issueId, [row(ID_A, REPO_A, { base_branch: 'dev' }), row(ID_B, REPO_B)]);

    expect(rowsOf(db, issueId).filter((r) => r.dev_server)).toEqual([
      expect.objectContaining({ repository_url: REPO_B }),
    ]);
  });

  it('флаг на новой строке ставится атомарно', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A, devServer: true }]);

    await put(db, issueId, [
      row(ID_A, REPO_A, { dev_server: false }),
      { repository_url: REPO_B, base_branch: 'main', dev_server: true },
    ]);

    expect(rowsOf(db, issueId).filter((r) => r.dev_server)).toEqual([
      expect.objectContaining({ repository_url: REPO_B }),
    ]);
  });

  it('флаг удалённой строки не оставляется в задаче', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [
      { id: ID_A, url: REPO_A, devServer: true },
      { id: ID_B, url: REPO_B },
    ]);

    await put(db, issueId, [row(ID_B, REPO_B)]);

    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_B, dev_server: false }),
    ]);
  });

  it('новая репа уходит в клон фонового apply', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const { app, git } = makeApp(db);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE}/${issueId}/repositories`,
      payload: { repositories: [row(ID_A, REPO_A), { repository_url: REPO_C, base_branch: 'main' }] },
    });

    expect(response.statusCode).toBe(200);
    expect(
      await waitFor(() =>
        git.prepares.some((prepare) =>
          prepareUrls(prepare).includes(REPO_C),
        ),
      ),
    ).toBe(true);
    expect(
      git.prepares.flatMap(prepareUrls),
    ).not.toContain(REPO_A);
  });

  it('тот же payload чинит клон, которого нет на диске', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const { app, git } = makeApp(db);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE}/${issueId}/repositories`,
      payload: { repositories: [row(ID_A, REPO_A)] },
    });

    expect(response.statusCode).toBe(200);
    expect(
      await waitFor(() =>
        git.prepares.some((prepare) =>
          prepareUrls(prepare).includes(REPO_A),
        ),
      ),
    ).toBe(true);
    expect(git.prepares.flatMap(prepareUrls)).toEqual([REPO_A]);
    expect(
      await waitFor(() =>
        db
          .select({ status: stepRuns.status })
          .from(stepRuns)
          .where(eq(stepRuns.issue_id, issueId))
          .all()
          .some((run) => run.status === StepRunStatus.success),
      ),
    ).toBe(true);
  });

  it('тот же payload при готовом клоне не зовёт git и не пишет маркер', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const { app, git, workspaceRoot } = makeApp(db);
    mkdirSync(join(workspaceRoot, issueId, 'alpha', '.git'), { recursive: true });

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE}/${issueId}/repositories`,
      payload: { repositories: [row(ID_A, REPO_A)] },
    });

    expect(response.statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(git.prepares).toEqual([]);
    expect(
      db
        .select({ id: stepRuns.id })
        .from(stepRuns)
        .where(eq(stepRuns.issue_id, issueId))
        .all(),
    ).toEqual([]);
  });

  it('200 отдаёт обновлённую задачу с id и dev_server строк', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);

    const response = await put(db, issueId, [row(ID_A, REPO_A, { dev_server: true })]);

    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe(issueId);
    expect(response.json().repositories).toEqual([
      expect.objectContaining({ id: ID_A, dev_server: true }),
    ]);
  });

});

describe('API задачи отдаёт состояние dev-сервера', () => {
  it('GET /issues/:id включает dev_server_pid и флаг точки входа', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A, devServer: true }]);
    const pid = livePid();
    db.update(issues)
      .set({ dev_server_port: 5151, dev_server_pid: pid })
      .where(eq(issues.id, issueId))
      .run();
    const { app } = makeApp(db);

    const response = await app.inject({ method: 'GET', url: `${ROUTE}/${issueId}` });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      dev_server_port?: number | null;
      dev_server_pid?: number | null;
      repositories: { dev_server: boolean }[];
    };
    expect(body.dev_server_port).toBe(5151);
    expect(body.dev_server_pid).toBe(pid);
    expect(body.repositories.map((repository) => repository.dev_server)).toEqual([
      true,
    ]);
  });

  it('GET обнуляет пару, когда dev_server_pid мёртв', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A, devServer: true }]);
    db.update(issues)
      .set({ dev_server_port: 5153, dev_server_pid: 2 ** 30 })
      .where(eq(issues.id, issueId))
      .run();
    const { app } = makeApp(db);

    const response = await app.inject({ method: 'GET', url: `${ROUTE}/${issueId}` });

    const body = response.json() as {
      dev_server_port?: number | null;
      dev_server_pid?: number | null;
    };
    expect(body.dev_server_pid).toBeNull();
    expect(body.dev_server_port).toBeNull();
  });

  it('PUT отвечает задачей с dev_server_pid после применения правки', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db, [{ id: ID_A, url: REPO_A }]);
    const pid = livePid();
    db.update(issues)
      .set({ dev_server_port: 5152, dev_server_pid: pid })
      .where(eq(issues.id, issueId))
      .run();

    const response = await put(db, issueId, [
      row(ID_A, REPO_A, { base_branch: 'dev' }),
    ]);

    expect(response.statusCode).toBe(200);
    expect((response.json() as { dev_server_pid?: number | null }).dev_server_pid).toBe(
      pid,
    );
  });
});

describe('POST /issues — точка входа выбирается телом запроса', () => {
  async function create(repositories: unknown[]): Promise<{ db: Db; issueId: string }> {
    const db = createDb(':memory:');
    const { app } = makeApp(db);
    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      payload: { title: 'Точка входа', repositories, run_immediately: false },
    });
    expect(response.statusCode).toBe(201);
    return { db, issueId: response.json().id as string };
  }

  it('явный выбор из тела побеждает автовыбор первой bootstrap-строки', async () => {
    const { db, issueId } = await create([
      { repository_url: REPO_A, base_branch: 'main', dev_server: false },
      { repository_url: REPO_B, base_branch: 'main', dev_server: true },
    ]);

    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, dev_server: false }),
      expect.objectContaining({ repository_url: REPO_B, dev_server: true }),
    ]);
  });

  it('все false в теле дают задачу без точки входа', async () => {
    const { db, issueId } = await create([
      { repository_url: REPO_A, base_branch: 'main', dev_server: false },
      { repository_url: REPO_B, base_branch: 'main', dev_server: false },
    ]);

    expect(rowsOf(db, issueId).filter((row) => row.dev_server)).toEqual([]);
  });

  it('без поля dev_server остаётся автовыбор первой bootstrap-строки', async () => {
    const { db, issueId } = await create([
      { repository_url: REPO_A, base_branch: 'main' },
      { repository_url: REPO_B, base_branch: 'main', bootstrap_enabled: false },
    ]);

    expect(rowsOf(db, issueId)).toEqual([
      expect.objectContaining({ repository_url: REPO_A, dev_server: true }),
      expect.objectContaining({ repository_url: REPO_B, dev_server: false }),
    ]);
  });

  it('dev_server без bootstrap в теле создания → 400', async () => {
    const db = createDb(':memory:');
    const { app } = makeApp(db);

    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      payload: {
        title: 'Точка входа',
        run_immediately: false,
        repositories: [
          {
            repository_url: REPO_A,
            base_branch: 'main',
            bootstrap_enabled: false,
            dev_server: true,
          },
        ],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('bootstrap');
  });

  it('две явные точки входа в теле создания → 400', async () => {
    const db = createDb(':memory:');
    const { app } = makeApp(db);

    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      payload: {
        title: 'Точка входа',
        run_immediately: false,
        repositories: [
          { repository_url: REPO_A, base_branch: 'main', dev_server: true },
          { repository_url: REPO_B, base_branch: 'main', dev_server: true },
        ],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('только одна');
  });
});
