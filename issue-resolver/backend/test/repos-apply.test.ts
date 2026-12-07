import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineStep, StepRunStatus, SyntheticDevopsContext, TaskStatus } from '@issue-resolver/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issueRepositories, issues, iterations, stepRuns } from '../src/db/schema';
import { FakeGitService } from '../src/git/service';
import type { GitPrepareInput } from '../src/git/types';
import { InMemorySseHub } from '../src/sse/hub';
import type { SSEEvent } from '@issue-resolver/shared';
import type { DevOpsAgent, DevOpsResult } from '../src/workflow/devops';
import type { DevOpsFactory } from '../src/workflow/engine';
import { applyRepositories } from '../src/workflow/repos-apply';
import { claimWorkspacePrepare } from '../src/workflow/prepare-claim';
import {
  repositoriesDelta,
  type RepositoryRow,
} from '../src/workflow/repos-delta';
import { runDevopsAgent } from '../src/workflow/devops-run';
import { tracedDb } from './fixtures/traced-db';

vi.mock('../src/workflow/devops-run', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/workflow/devops-run')>();
  return { ...actual, runDevopsAgent: vi.fn(actual.runDevopsAgent) };
});

const NOW = '2026-06-01T00:00:00.000Z';
const REPO_A = 'https://git.example.com/acme/alpha.git';
const REPO_B = 'https://git.example.com/acme/beta.git';
const REPO_C = 'https://git.example.com/acme/gamma.git';
const STORED_PORT = 5199;

const roots: string[] = [];

afterEach(() => {
  vi.mocked(runDevopsAgent).mockClear();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function row(url: string, extra: Partial<RepositoryRow> = {}): RepositoryRow {
  return {
    id: url,
    repository_url: url,
    base_branch: 'main',
    bootstrap_enabled: true,
    dev_server: false,
    ...extra,
  };
}

function preparedUrls(prepare: GitPrepareInput): string[] {
  return prepare.repositories.map((repo) => repo.repository_url);
}

function nameOf(url: string): string {
  return url.split('/').pop()!.replace(/\.git$/, '');
}

function seed(db: Db, workspaceRoot: string, ...groups: RepositoryRow[][]): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Применение репозиториев',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: TaskStatus.completed,
      dev_server_port: STORED_PORT,
      dev_server_pid: null,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  for (const group of groups) {
    for (const repository of group) {
      mkdirSync(
        join(workspaceRoot, issueId, nameOf(repository.repository_url), '.git'),
        { recursive: true },
      );
    }
  }
  return issueId;
}

function writeRows(db: Db, issueId: string, rows: RepositoryRow[]): void {
  db.delete(issueRepositories).where(eq(issueRepositories.issue_id, issueId)).run();
  for (const repository of rows) {
    db.insert(issueRepositories)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        repository_url: repository.repository_url,
        branch_name: repository.base_branch,
        create_mr: false,
        bootstrap_enabled: repository.bootstrap_enabled,
        dev_server: repository.dev_server,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
  }
}

interface DevopsCall {
  repoUrl: string;
  devPort: number;
}

function stubFactory(calls: DevopsCall[]): DevOpsFactory {
  return () => ({
    async runDevOps(
      _workspaceDir: string,
      repoUrl: string,
      _repoName: string,
      devServerPort?: number,
    ): Promise<DevOpsResult> {
      calls.push({ repoUrl, devPort: devServerPort ?? 0 });
      return { success: true, instructions: `instructions for ${repoUrl}` };
    },
  }) satisfies DevOpsAgent;
}

function makeDeps(
  workspaceRoot: string,
  calls: DevopsCall[],
  git = new FakeGitService(),
  sse = new InMemorySseHub(),
) {
  return {
    git,
    sse,
    devopsFactory: stubFactory(calls),
    workspaceRoot,
    local: true,
  };
}

function recordingHub(): { hub: InMemorySseHub; events: SSEEvent[] } {
  const hub = new InMemorySseHub();
  const events: SSEEvent[] = [];
  hub.subscribeGlobal((event) => {
    events.push(event);
  });
  return { hub, events };
}

function progressEvents(events: SSEEvent[]): Record<string, unknown>[] {
  return events
    .filter((event) => event.type === 'workspace_progress')
    .map((event) => JSON.parse(event.data as string) as Record<string, unknown>);
}

function devopsRuns(db: Db, issueId: string) {
  return db
    .select({ status: stepRuns.status, context: stepRuns.context, step: stepRuns.step })
    .from(stepRuns)
    .where(eq(stepRuns.issue_id, issueId))
    .all();
}

function stepRunListSelects(statements: string[]): string[] {
  return statements.filter((statement) => {
    if (!/^select/i.test(statement) || !/from "step_runs"/i.test(statement)) {
      return false;
    }
    const where = statement.slice(/where/i.test(statement) ? statement.search(/where/i) : statement.length);
    return /issue_id/i.test(where);
  });
}

function seedStepRun(
  db: Db,
  input: {
    issueId: string;
    iterationId: string | null;
    step: PipelineStep;
    attempt: number;
    context: string;
    status: StepRunStatus;
    events?: number;
  },
): string {
  const id = randomUUID();
  db.insert(stepRuns)
    .values({
      id,
      issue_id: input.issueId,
      iteration_id: input.iterationId,
      step: input.step,
      attempt: input.attempt,
      status: input.status,
      context: input.context,
      feedback: null,
      events: input.events
        ? Array.from({ length: input.events }, (_unused, index) => ({
            type: 'text' as const,
            text: `x${index}`.padEnd(256, 'x'),
          }))
        : [],
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function seedIterationRow(db: Db, issueId: string): string {
  const id = randomUUID();
  db.insert(iterations)
    .values({
      id,
      issue_id: issueId,
      number: 1,
      context: 'seed',
      steps: ['resolve'],
      status: TaskStatus.completed,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function issueRow(db: Db, issueId: string) {
  return (
    db
      .select({
        status: issues.status,
        port: issues.dev_server_port,
        pid: issues.dev_server_pid,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get() ?? null
  );
}

describe('repositoriesDelta', () => {
  it('пустая дельта при одинаковых списках', () => {
    const before = [row(REPO_A, { dev_server: true })];
    expect(repositoriesDelta(before, before.map((r) => ({ ...r }))).empty).toBe(true);
  });

  it('добавление, смена ветки и включение bootstrap дают devops, выключение — нет', () => {
    const before = [
      row(REPO_A),
      row(REPO_B, { bootstrap_enabled: false }),
      row(REPO_C, { bootstrap_enabled: true }),
    ];
    const after = [
      row(REPO_A, { base_branch: 'dev' }),
      row(REPO_B, { bootstrap_enabled: true }),
      row(REPO_C, { bootstrap_enabled: false }),
    ];
    const delta = repositoriesDelta(before, after);

    expect(delta.clone.map((r) => r.repository_url)).toEqual([]);
    expect(delta.devops.map((r) => r.repository_url).sort()).toEqual(
      [REPO_A, REPO_B].sort(),
    );
    expect(delta.artifactsOnly.map((r) => r.repository_url)).toEqual([REPO_C]);
    expect(delta.stopDevServer).toBe(false);
  });

  it('смена точки входа отправляет её в devops и требует рестарта', () => {
    const before = [row(REPO_A, { dev_server: true }), row(REPO_B)];
    const after = [row(REPO_A), row(REPO_B, { dev_server: true })];
    const delta = repositoriesDelta(before, after);

    expect(delta.entryBefore).toBe(REPO_A);
    expect(delta.entryAfter).toBe(REPO_B);
    expect(delta.devops.map((r) => r.repository_url)).toEqual([REPO_B]);
    expect(delta.stopDevServer).toBe(true);
  });

  it('останавливает прежнюю точку входа и удалённые строки, а не весь список', () => {
    const before = [
      row(REPO_A, { dev_server: true }),
      row(REPO_B),
      row(REPO_C),
    ];
    const after = [row(REPO_A), row(REPO_B, { dev_server: true })];
    const delta = repositoriesDelta(before, after);

    expect(delta.stoppedUrls.sort()).toEqual([REPO_A, REPO_C].sort());
    expect(delta.stopDevServer).toBe(true);
  });

  it('переезд точки входа не освобождает порт задачи', () => {
    const before = [row(REPO_A, { dev_server: true }), row(REPO_B)];
    const after = [row(REPO_A), row(REPO_B, { dev_server: true })];
    const delta = repositoriesDelta(before, after);

    expect(delta.entryAfter).toBe(REPO_B);
    expect(delta.stoppedUrls).toEqual([REPO_A]);
  });

  it('снятие точки входа без прочих изменений всё равно останавливает сервер', () => {
    const before = [row(REPO_A, { dev_server: true })];
    const after = [row(REPO_A, { dev_server: false })];
    const delta = repositoriesDelta(before, after);

    expect(delta.devops).toEqual([]);
    expect(delta.stopDevServer).toBe(true);
    expect(delta.entryAfter).toBeNull();
  });

  it('удаление bootstrap-репы чистит артефакты и не зовёт devops', () => {
    const before = [row(REPO_A), row(REPO_B, { bootstrap_enabled: false })];
    const after = [row(REPO_A)];
    const delta = repositoriesDelta(before, after);

    expect(delta.devops).toEqual([]);
    expect(delta.artifactsOnly.map((r) => r.repository_url)).toEqual([REPO_B]);
    expect(delta.empty).toBe(false);
  });
});

describe('applyRepositories', () => {
  it('читает состояние из issue_repositories, а не из аргумента', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A, { dev_server: true }), row(REPO_B)];
    const issueId = seed(db, root, before, [row(REPO_B, { dev_server: true })]);
    writeRows(db, issueId, [row(REPO_A), row(REPO_B, { dev_server: true })]);
    const calls: DevopsCall[] = [];

    await applyRepositories(db, makeDeps(root, calls), { issueId, before });

    expect(calls).toEqual([{ repoUrl: REPO_B, devPort: STORED_PORT }]);
  });

  it('клонит и ставит зависимости только для новых строк', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A), row(REPO_B)];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), { issueId, before });

    expect(git.prepares).toHaveLength(1);
    expect(preparedUrls(git.prepares[0])).toEqual([REPO_B]);
    expect(git.dependenciesInstalled).toEqual([[join(root, issueId, nameOf(REPO_B))]]);
    expect(calls.map((c) => c.repoUrl)).toEqual([REPO_B]);
  });

  it('пустая дельта не трогает ни git, ни devops, ни порты', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A, { dev_server: true })];
    const issueId = seed(db, root, before);
    writeRows(db, issueId, before);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), { issueId, before });

    expect(git.prepares).toEqual([]);
    expect(git.dependenciesInstalled).toEqual([]);
    expect(calls).toEqual([]);
    expect(devopsRuns(db, issueId)).toEqual([]);
    expect(issueRow(db, issueId)).toEqual({
      status: TaskStatus.completed,
      port: STORED_PORT,
      pid: null,
    });
  });

  it('пустая дельта переносит клон, которого нет на диске', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const rows = [row(REPO_A, { dev_server: true })];
    const issueId = seed(db, root);
    writeRows(db, issueId, rows);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), {
      issueId,
      before: rows,
    });

    expect(git.prepares).toHaveLength(1);
    expect(preparedUrls(git.prepares[0])).toEqual([REPO_A]);
    expect(git.prepares[0].repositories.map((repo) => repo.base_branch)).toEqual(['main']);
    expect(git.prepares[0].workspacePath).toBe(join(root, issueId));
    expect(git.dependenciesInstalled).toEqual([]);
    expect(calls).toEqual([]);
    expect(devopsRuns(db, issueId)).toEqual([
      { status: 'success', context: 'repos-edited', step: 'devops' },
    ]);
    expect(issueRow(db, issueId)).toEqual({
      status: TaskStatus.completed,
      port: STORED_PORT,
      pid: null,
    });
  });

  it('чинит только пропавшие строки, готовые на диске не клонирует', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const ready = row(REPO_A);
    const lost = row(REPO_B);
    const issueId = seed(db, root, [ready]);
    writeRows(db, issueId, [ready, lost]);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), {
      issueId,
      before: [ready, lost],
    });

    expect(git.prepares).toHaveLength(1);
    expect(preparedUrls(git.prepares[0])).toEqual([REPO_B]);
    expect(calls).toEqual([]);
  });

  it('клон под другим именем не считается пропавшим и не будит apply', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const rows = [row(REPO_A)];
    const issueId = seed(db, root);
    writeRows(db, issueId, rows);
    const nested = join(root, issueId, 'reference', 'alpha');
    mkdirSync(join(nested, '.git'), { recursive: true });
    writeFileSync(
      join(nested, '.git', 'config'),
      `[remote "origin"]\n\turl = ${REPO_A}\n`,
    );
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), {
      issueId,
      before: rows,
    });

    expect(git.prepares).toEqual([]);
    expect(calls).toEqual([]);
    expect(devopsRuns(db, issueId)).toEqual([]);
  });

  it('shallow-клон build-репы чинится переносом, reference-репа остаётся как есть', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const build = row(REPO_A);
    const reference = row(REPO_B, { bootstrap_enabled: false });
    const issueId = seed(db, root);
    writeRows(db, issueId, [build, reference]);
    for (const [repositoryUrl, dirName] of [
      [REPO_A, 'alpha-nest'],
      [REPO_B, 'beta-nest'],
    ] as const) {
      const nested = join(root, issueId, 'reference', dirName);
      mkdirSync(join(nested, '.git'), { recursive: true });
      writeFileSync(
        join(nested, '.git', 'config'),
        `[remote "origin"]\n\turl = ${repositoryUrl}\n`,
      );
      writeFileSync(join(nested, '.git', 'shallow'), 'abc123\n');
    }
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), {
      issueId,
      before: [build, reference],
    });

    expect(git.prepares).toHaveLength(1);
    expect(preparedUrls(git.prepares[0])).toEqual([REPO_A]);
    expect(git.prepares[0].repositories).toEqual([
      expect.objectContaining({
        repository_url: REPO_A,
        bootstrap_enabled: true,
      }),
    ]);
    expect(calls).toEqual([]);
  });

  it('заблокированный devops закрывает маркер skipped с причиной', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const after = [row(REPO_A)];
    const issueId = seed(db, root, after);
    writeRows(db, issueId, after);
    const git = new FakeGitService();
    const calls: DevopsCall[] = [];
    const { hub, events } = recordingHub();
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const releasePrepare = claimWorkspacePrepare(issueId);

    try {
      await applyRepositories(db, makeDeps(root, calls, git, hub), {
        issueId,
        before: [],
      });
    } finally {
      releasePrepare();
      errorSpy.mockRestore();
    }

    expect(calls).toEqual([]);
    expect(devopsRuns(db, issueId)).toEqual([
      { status: StepRunStatus.skipped, context: 'repos-edited', step: 'devops' },
    ]);
    const run = db
      .select({ feedback: stepRuns.feedback })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .get();
    expect(run?.feedback).toBe('идёт подготовка рабочей папки');
    expect(
      progressEvents(events).filter(
        (data) => data.step === 'devops' && data.message === 'пропущен',
      ),
    ).toEqual([
      { step: 'devops', repo: nameOf(REPO_A), status: 'warning', message: 'пропущен' },
    ]);
  });

  it('провал повторного переноса закрывает маркер failed с причиной', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const rows = [row(REPO_A)];
    const issueId = seed(db, root);
    writeRows(db, issueId, rows);
    const git = new FakeGitService();
    git.failNextWith(new Error('transfer timeout after 1800000ms'));
    const { hub, events } = recordingHub();

    await applyRepositories(db, makeDeps(root, [], git, hub), {
      issueId,
      before: rows,
    });

    const runs = db
      .select({ status: stepRuns.status, feedback: stepRuns.feedback })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe(StepRunStatus.failed);
    expect(runs[0].feedback).toContain('transfer timeout');
    expect(issueRow(db, issueId)?.status).toBe(TaskStatus.completed);
    const failed = progressEvents(events).filter((data) => data.status === 'error');
    expect(failed).toHaveLength(1);
    expect(failed[0].repo).toBe(nameOf(REPO_A));
  });

  it('пустая дельта при готовом клоне остаётся пустой работой', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const rows = [row(REPO_A), row(REPO_B)];
    const issueId = seed(db, root, rows);
    writeRows(db, issueId, rows);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), {
      issueId,
      before: rows,
    });

    expect(git.prepares).toEqual([]);
    expect(devopsRuns(db, issueId)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('непустая дельта остаётся дельтой: пропавший клон другой строки не чинится', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A), row(REPO_B)];
    const issueId = seed(db, root, [row(REPO_B)]);
    writeRows(db, issueId, after);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), { issueId, before });

    expect(git.prepares).toHaveLength(1);
    expect(preparedUrls(git.prepares[0])).toEqual([REPO_B]);
  });

  it('перезапуск при смене точки входа использует сохранённый порт', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A, { dev_server: true }), row(REPO_B)];
    const after = [row(REPO_A), row(REPO_B, { dev_server: true })];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const calls: DevopsCall[] = [];

    await applyRepositories(db, makeDeps(root, calls), { issueId, before });

    expect(calls).toEqual([{ repoUrl: REPO_B, devPort: STORED_PORT }]);
    expect(issueRow(db, issueId)?.port).toBe(STORED_PORT);
  });

  it('смена ветки уже клонированной репы не клонирует заново, но зовёт devops', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A, { base_branch: 'dev' })];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), { issueId, before });

    expect(git.prepares).toEqual([]);
    expect(calls.map((c) => c.repoUrl)).toEqual([REPO_A]);
  });

  it('bootstrap 1→0: без devops, инструкции и DEV_SERVER.sh удалены', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A), row(REPO_B)];
    const after = [row(REPO_A), row(REPO_B, { bootstrap_enabled: false })];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const dirB = join(root, issueId, nameOf(REPO_B));
    writeFileSync(join(dirB, 'RUN_INSTRUCTIONS.md'), 'old run instructions');
    writeFileSync(join(dirB, 'DEV_SERVER.sh'), '#!/bin/sh\necho run\n');
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();

    await applyRepositories(db, makeDeps(root, calls, git), { issueId, before });

    expect(calls).toEqual([]);
    expect(git.prepares).toEqual([]);
    expect(existsSync(join(dirB, 'RUN_INSTRUCTIONS.md'))).toBe(false);
    expect(existsSync(join(dirB, 'DEV_SERVER.sh'))).toBe(false);
  });

  it('снятие точки входа обнуляет порт и pid задачи', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A, { dev_server: true })];
    const after = [row(REPO_A, { dev_server: false })];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    db.update(issues)
      .set({ dev_server_pid: 999999 })
      .where(eq(issues.id, issueId))
      .run();
    const calls: DevopsCall[] = [];

    await applyRepositories(db, makeDeps(root, calls), { issueId, before });

    expect(calls).toEqual([]);
    expect(issueRow(db, issueId)).toEqual({
      status: TaskStatus.completed,
      port: null,
      pid: null,
    });
  });

  it('неудачный клон помечает step_run failed, не трогая статус задачи и итераций', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A), row(REPO_B)];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    db.insert(iterations)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        number: 1,
        context: 'run',
        steps: ['resolve'],
        status: TaskStatus.completed,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    const calls: DevopsCall[] = [];
    const git = new FakeGitService();
    git.failNextWith(new Error('git clone died'));

    await applyRepositories(db, makeDeps(root, calls, git), { issueId, before });

    expect(calls).toEqual([]);
    expect(issueRow(db, issueId)?.status).toBe(TaskStatus.completed);
    const run = db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .all();
    expect(run).toHaveLength(1);
    expect(run[0].step).toBe('devops');
    expect(run[0].status).toBe('failed');
    expect(run[0].context).toBe('repos-edited');
    expect(run[0].feedback).toContain('git clone died');
    expect(
      db
        .select({ status: iterations.status })
        .from(iterations)
        .where(eq(iterations.issue_id, issueId))
        .all(),
    ).toEqual([{ status: TaskStatus.completed }]);
  });

  it('workspace_progress об ошибке клона называет репозиторий', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A), row(REPO_B)];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const git = new FakeGitService();
    git.failNextWith(new Error('clone refused'));
    const { hub, events } = recordingHub();

    await applyRepositories(db, makeDeps(root, [], git, hub), { issueId, before });

    const failed = progressEvents(events).filter(
      (data) => data.status === 'error',
    );
    expect(failed).toHaveLength(1);
    expect(failed[0].repo).toBe(nameOf(REPO_B));
    expect(failed[0].message).toContain('clone refused');
  });

  it('маркер apply закрывается успехом после чистки артефактов', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A), row(REPO_B)];
    const after = [row(REPO_A)];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const calls: DevopsCall[] = [];

    await applyRepositories(db, makeDeps(root, calls), { issueId, before });

    expect(devopsRuns(db, issueId)).toEqual([
      { status: 'success', context: 'repos-edited', step: 'devops' },
    ]);
  });

  it('бросок на старте DevOps-сессии закрывает свой маркер', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A), row(REPO_B, { dev_server: true })];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    vi.mocked(runDevopsAgent).mockRejectedValueOnce(
      new Error('registry offline'),
    );
    const calls: DevopsCall[] = [];

    await applyRepositories(db, makeDeps(root, calls), { issueId, before });

    const runs = db
      .select({ status: stepRuns.status, feedback: stepRuns.feedback })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe(StepRunStatus.failed);
    expect(runs[0].feedback).toContain('registry offline');
    expect(issueRow(db, issueId)?.status).toBe(TaskStatus.completed);
  });

  it('провал apply не трогает старый открытый маркер: статус и null feedback остаются', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const rows = [row(REPO_A)];
    const issueId = seed(db, root);
    writeRows(db, issueId, rows);
    const olderId = randomUUID();
    db.insert(stepRuns)
      .values({
        id: olderId,
        issue_id: issueId,
        iteration_id: null,
        step: PipelineStep.devops,
        attempt: 1,
        status: StepRunStatus.running,
        context: SyntheticDevopsContext.repos_edited,
        feedback: null,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    const git = new FakeGitService();
    git.failNextWith(new Error('clone refused by remote'));

    await applyRepositories(db, makeDeps(root, [], git), {
      issueId,
      before: rows,
    });

    const runs = db
      .select({
        id: stepRuns.id,
        status: stepRuns.status,
        feedback: stepRuns.feedback,
      })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .orderBy(sql`rowid`)
      .all();
    const older = runs.find((run) => run.id === olderId);
    const mine = runs.find((run) => run.id !== olderId);

    expect(runs).toHaveLength(2);
    expect(older?.status).toBe(StepRunStatus.running);
    expect(older?.feedback).toBeNull();
    expect(mine?.status).toBe(StepRunStatus.failed);
    expect(mine?.feedback).toContain('clone refused');
  });

  it('devops-прогон редактирования пишется с context repos-edited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const before = [row(REPO_A)];
    const after = [row(REPO_A), row(REPO_C, { dev_server: true })];
    const issueId = seed(db, root, before, after);
    writeRows(db, issueId, after);
    const calls: DevopsCall[] = [];

    await applyRepositories(db, makeDeps(root, calls), { issueId, before });

    expect(calls.map((c) => c.repoUrl)).toEqual([REPO_C]);
    expect(devopsRuns(db, issueId)).toEqual([
      { status: 'success', context: 'repos-edited', step: 'devops' },
      { status: 'success', context: 'repos-edited', step: 'devops' },
    ]);
  });
});

describe('номер попытки и ширина чтения step_runs', () => {
  it('попытка = все строки devops задачи, независимо от context и iteration_id', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const db = createDb(':memory:');
    const rows = [row(REPO_A)];
    const issueId = seed(db, root);
    writeRows(db, issueId, rows);
    const iterationId = seedIterationRow(db, issueId);
    seedStepRun(db, {
      issueId,
      iterationId,
      step: PipelineStep.devops,
      attempt: 1,
      context: 'manual',
      status: StepRunStatus.success,
    });
    seedStepRun(db, {
      issueId,
      iterationId: null,
      step: PipelineStep.devops,
      attempt: 2,
      context: SyntheticDevopsContext.dev_server_restart,
      status: StepRunStatus.failed,
    });
    seedStepRun(db, {
      issueId,
      iterationId: null,
      step: PipelineStep.resolve,
      attempt: 1,
      context: 'manual',
      status: StepRunStatus.success,
    });
    seedStepRun(db, {
      issueId,
      iterationId: null,
      step: PipelineStep.devops,
      attempt: 3,
      context: SyntheticDevopsContext.repos_edited,
      status: StepRunStatus.success,
    });

    await applyRepositories(db, makeDeps(root, []), { issueId, before: rows });

    const newest = db
      .select({
        attempt: stepRuns.attempt,
        context: stepRuns.context,
        status: stepRuns.status,
        iterationId: stepRuns.iteration_id,
      })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .orderBy(sql`rowid`)
      .all()
      .at(-1);
    expect(newest).toEqual({
      attempt: 4,
      context: SyntheticDevopsContext.repos_edited,
      status: StepRunStatus.success,
      iterationId: null,
    });
  });

  it('списочные чтения step_runs в apply больше не тянут events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-apply-trace-'));
    const root = mkdtempSync(join(tmpdir(), 'ir-apply-'));
    roots.push(root);
    const trace: string[] = [];
    const db = tracedDb(join(dir, 'trace.db'), trace);
    const rows = [row(REPO_A)];
    const issueId = seed(db, root);
    writeRows(db, issueId, rows);
    seedStepRun(db, {
      issueId,
      iterationId: null,
      step: PipelineStep.devops,
      attempt: 1,
      context: SyntheticDevopsContext.repos_edited,
      status: StepRunStatus.pending,
      events: 400,
    });
    const git = new FakeGitService();
    git.failNextWith(new Error('clone refused'));

    const mark = trace.length;
    await applyRepositories(db, makeDeps(root, [], git), {
      issueId,
      before: rows,
    });
    const listSelects = stepRunListSelects(trace.slice(mark));

    expect(listSelects.length).toBeGreaterThan(0);
    expect(listSelects.some((statement) => /count\(/i.test(statement))).toBe(
      true,
    );
    expect(listSelects.filter((statement) => /"events"/.test(statement))).toEqual(
      [],
    );

    const closed = db
      .select({
        attempt: stepRuns.attempt,
        status: stepRuns.status,
        feedback: stepRuns.feedback,
      })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .orderBy(sql`rowid`)
      .all();
    expect(closed.map((run) => run.status)).toEqual(['pending', 'failed']);
    expect(closed[1]).toMatchObject({ attempt: 2, status: 'failed' });
    expect(closed[0].feedback).toBeNull();

    rmSync(dir, { recursive: true, force: true });
  });
});
