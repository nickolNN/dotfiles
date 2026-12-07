import { RunInstructionsStatus } from '@issue-resolver/shared';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb, type Db } from '../src/db/client';
import { DDL } from '../src/db/ddl';
import { dbPathFromEnv } from '../src/db/paths';
import { runMigrations } from '../src/db/migrations';
import { issueRepositories, issues, repositories } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { prepareWorkspace } from '../src/workflow/engine';
import type { RunInstructionsPort } from '../src/workflow/engine';
import { dbRunInstructionsStore } from '../src/workflow/db-adapters';
import { FakeDevOpsAgent } from './fixtures/fake-devops';

const NOW = '2026-12-04T00:00:00Z';
const APP_URL = 'https://git.example.com/acme/app.git';
const LIB_URL = 'https://git.example.com/acme/lib.git';
const BROWSE_URL = 'https://git.example.com/projects/ACME/repos/app/browse';
const CLONE_URL = 'https://git.example.com/scm/acme/app.git';

let dir: string | undefined;
const workspaceDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of workspaceDirs.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function tempFile(name: string): string {
  dir ??= mkdtempSync(join(tmpdir(), 'ir-run-instructions-'));
  return join(dir, name);
}

function open(file: string): Database.Database {
  const sqlite = new Database(file);
  sqlite.pragma('foreign_keys = ON');
  return sqlite;
}

function seedIssue(db: Db, id: string): void {
  db.insert(issues)
    .values({
      id,
      title: `Задача ${id}`,
      pipeline_steps: ['resolve'],
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function seedRow(
  db: Db,
  row: {
    id: string;
    issue?: string;
    url?: string;
    branch?: string;
  },
): void {
  db.insert(issueRepositories)
    .values({
      id: row.id,
      issue_id: row.issue ?? 'issue-1',
      repository_url: row.url ?? APP_URL,
      branch_name: row.branch ?? 'main',
      create_mr: false,
      bootstrap_enabled: true,
      dev_server: false,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function seedGlobal(
  db: Db,
  row: {
    id: string;
    url?: string;
    cloneUrl?: string | null;
    instructions?: string | null;
    status?: RunInstructionsStatus;
    credentials?: string | null;
  },
): void {
  db.insert(repositories)
    .values({
      id: row.id,
      url: row.url ?? APP_URL,
      clone_url: row.cloneUrl ?? null,
      run_instructions: row.instructions ?? null,
      run_instructions_status: row.status ?? RunInstructionsStatus.unknown,
      test_credentials: row.credentials ?? null,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function rowOf(db: Db, id: string): typeof issueRepositories.$inferSelect {
  const row = db
    .select()
    .from(issueRepositories)
    .where(eq(issueRepositories.id, id))
    .get();
  if (!row) throw new Error(`issue repository not found: ${id}`);
  return row;
}

function globalOf(db: Db, id: string): typeof repositories.$inferSelect {
  const row = db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .get();
  if (!row) throw new Error(`repository not found: ${id}`);
  return row;
}

describe('dbRunInstructionsStore — кэш принадлежит строке issue_repositories', () => {
  it('спасает инструкции, когда в реестре нет строки репозитория', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    const store = dbRunInstructionsStore(db);

    store.saveGenerated('row-1', '# Run\nnpm ci');

    expect(rowOf(db, 'row-1').run_instructions).toBe('# Run\nnpm ci');
    expect(rowOf(db, 'row-1').run_instructions_status).toBe(
      RunInstructionsStatus.generated,
    );
    expect(store.getInstructions('row-1')).toBe('# Run\nnpm ci');
    expect(db.select().from(repositories).all()).toHaveLength(0);
  });

  it('зеркалом обновляет глобальную строку, когда она есть', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedGlobal(db, { id: 'global-1' });
    const store = dbRunInstructionsStore(db);

    store.saveGenerated('row-1', '# Run\npnpm dev');

    expect(globalOf(db, 'global-1').run_instructions).toBe('# Run\npnpm dev');
    expect(globalOf(db, 'global-1').run_instructions_status).toBe(
      RunInstructionsStatus.generated,
    );
  });

  it('зеркало ловит глобальную строку по clone-URL, а не по тексту', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1', url: CLONE_URL });
    seedGlobal(db, { id: 'global-1', url: BROWSE_URL, cloneUrl: CLONE_URL });
    const store = dbRunInstructionsStore(db);

    store.saveGenerated('row-1', '# Run\nmake');

    expect(globalOf(db, 'global-1').run_instructions).toBe('# Run\nmake');
    expect(rowOf(db, 'row-1').repository_url).toBe(CLONE_URL);
  });

  it('читает fall back на глобальную строку, пока своя колонка пуста', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedGlobal(db, {
      id: 'global-1',
      instructions: '# Старые инструкции',
      status: RunInstructionsStatus.generated,
    });
    const store = dbRunInstructionsStore(db);

    expect(store.getInstructions('row-1')).toBe('# Старые инструкции');
    expect(store.getStatus('row-1')).toBe(RunInstructionsStatus.generated);
    expect(rowOf(db, 'row-1').run_instructions).toBeNull();
  });

  it('статус unknown в строке задачи не скрывает статус реестра', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedGlobal(db, {
      id: 'global-1',
      instructions: '# Из реестра',
      status: RunInstructionsStatus.failed,
    });
    const store = dbRunInstructionsStore(db);

    expect(store.getStatus('row-1')).toBe(RunInstructionsStatus.failed);
  });

  it('своя колонка важнее глобальной строки', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedGlobal(db, {
      id: 'global-1',
      instructions: '# Из реестра',
      status: RunInstructionsStatus.generated,
    });
    const store = dbRunInstructionsStore(db);
    store.saveGenerated('row-1', '# Свои');

    expect(store.getInstructions('row-1')).toBe('# Свои');
    expect(store.getStatus('row-1')).toBe(RunInstructionsStatus.generated);
  });

  it('saveFailed обнуляет и строку задачи, и зеркало', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedGlobal(db, { id: 'global-1' });
    const store = dbRunInstructionsStore(db);
    store.saveGenerated('row-1', '# Run');

    store.saveFailed('row-1');

    expect(rowOf(db, 'row-1').run_instructions).toBeNull();
    expect(rowOf(db, 'row-1').run_instructions_status).toBe(
      RunInstructionsStatus.failed,
    );
    expect(globalOf(db, 'global-1').run_instructions).toBeNull();
    expect(globalOf(db, 'global-1').run_instructions_status).toBe(
      RunInstructionsStatus.failed,
    );
    expect(store.getInstructions('row-1')).toBeNull();
  });

  it('строки одного репозитория не затирают инструкции друг друга', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedRow(db, { id: 'row-2', branch: 'release' });
    const store = dbRunInstructionsStore(db);

    store.saveGenerated('row-1', '# Только для row-1');
    store.saveFailed('row-2');

    expect(rowOf(db, 'row-1').run_instructions).toBe('# Только для row-1');
    expect(rowOf(db, 'row-2').run_instructions).toBeNull();
    expect(rowOf(db, 'row-2').run_instructions_status).toBe(
      RunInstructionsStatus.failed,
    );
    expect(store.getInstructions('row-2')).toBeNull();
    expect(store.getInstructions('row-1')).toBe('# Только для row-1');
  });

  it('чужой id: warning, и ни одна таблица не тронута', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedGlobal(db, { id: 'global-1', instructions: '# Из реестра' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = dbRunInstructionsStore(db);

    store.saveGenerated('missing-row', '# Run');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('missing-row'),
    );
    expect(globalOf(db, 'global-1').run_instructions).toBe('# Из реестра');
    expect(store.getInstructions('missing-row')).toBeNull();
    expect(store.getStatus('missing-row')).toBeUndefined();
  });

  it('getCredentials остаётся по URL реестра', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });
    seedGlobal(db, { id: 'global-1', credentials: 'robot · secret' });
    const store = dbRunInstructionsStore(db);

    expect(store.getCredentials?.(APP_URL)).toBe('robot · secret');
    expect(store.getCredentials?.(LIB_URL)).toBeNull();
  });
});

describe('миграция — backfill инструкций в строки задачи', () => {
  function legacyDdl(): string {
    const table =
      /CREATE TABLE IF NOT EXISTS issue_repositories \([\s\S]*?\n\);/.exec(
        DDL,
      )?.[0];
    if (!table) throw new Error('DDL no longer has issue_repositories');
    const stripped = table
      .replace(/^  run_instructions TEXT,\n/gm, '')
      .replace(
        /^  run_instructions_status TEXT NOT NULL DEFAULT 'unknown',\n/gm,
        '',
      );
    if (stripped.includes('run_instructions')) {
      throw new Error('legacy DDL still declares the instruction columns');
    }
    return DDL.replace(table, stripped);
  }

  function createLegacyDb(file: string): void {
    const sqlite = open(file);
    sqlite.exec(legacyDdl());
    sqlite
      .prepare(
        `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
         VALUES ('issue-1', 'legacy', '["resolve"]', 'completed', ?, ?)`,
      )
      .run(NOW, NOW);
    const insertRepository = sqlite.prepare(
      `INSERT INTO issue_repositories (
         id, issue_id, repository_url, branch_name, create_mr,
         bootstrap_enabled, dev_server, created_at, updated_at
       ) VALUES (?, 'issue-1', ?, 'main', 0, 1, 0, ?, ?)`,
    );
    insertRepository.run('row-1', CLONE_URL, NOW, NOW);
    insertRepository.run('row-2', LIB_URL, NOW, NOW);
    sqlite
      .prepare(
        `INSERT INTO repositories (
           id, url, clone_url, run_instructions, run_instructions_status,
           created_at, updated_at
         ) VALUES ('global-1', ?, ?, '# Из реестра', 'generated', ?, ?)`,
      )
      .run(BROWSE_URL, CLONE_URL, NOW, NOW);
    sqlite.close();
  }

  function instructionsOf(file: string): Record<string, [string | null, string]> {
    const sqlite = open(file);
    try {
      return Object.fromEntries(
        (
          sqlite
            .prepare(
              `SELECT id, run_instructions, run_instructions_status
               FROM issue_repositories ORDER BY rowid`,
            )
            .all() as {
            id: string;
            run_instructions: string | null;
            run_instructions_status: string;
          }[]
        ).map((row) => [row.id, [row.run_instructions, row.run_instructions_status]]),
      );
    } finally {
      sqlite.close();
    }
  }

  function columnNames(file: string): string[] {
    const sqlite = open(file);
    try {
      return (sqlite.pragma('table_info(issue_repositories)') as { name: string }[]).map(
        (column) => column.name,
      );
    } finally {
      sqlite.close();
    }
  }

  it('старая база получает обе колонки и копирует пару по совпадению URL', () => {
    const file = tempFile('backfill.db');
    createLegacyDb(file);
    const sqlite = open(file);
    runMigrations(sqlite);
    sqlite.close();

    expect(instructionsOf(file)).toEqual({
      'row-1': ['# Из реестра', 'generated'],
      'row-2': [null, 'unknown'],
    });
  });

  it('повторная миграция не затирает инструкции, изменённые после backfill', () => {
    const file = tempFile('idempotent.db');
    createLegacyDb(file);
    const first = open(file);
    runMigrations(first);
    first.close();

    const edited = open(file);
    edited
      .prepare('UPDATE issue_repositories SET run_instructions = ? WHERE id = ?')
      .run('# Свои', 'row-1');
    edited
      .prepare('UPDATE repositories SET run_instructions = ? WHERE id = ?')
      .run('# Реестр стал другим', 'global-1');
    edited.close();

    const second = open(file);
    expect(() => runMigrations(second)).not.toThrow();
    second.close();

    expect(instructionsOf(file)['row-1']).toEqual(['# Свои', 'generated']);
  });

  it('миграция не затирает строку, где инструкции уже были NULL, а пара исчезла', () => {
    const file = tempFile('no-global.db');
    const sqlite = open(file);
    sqlite.exec(legacyDdl());
    sqlite
      .prepare(
        `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
         VALUES ('issue-1', 'legacy', '["resolve"]', 'completed', ?, ?)`,
      )
      .run(NOW, NOW);
    sqlite
      .prepare(
        `INSERT INTO issue_repositories (
           id, issue_id, repository_url, branch_name, create_mr,
           bootstrap_enabled, dev_server, created_at, updated_at
         ) VALUES ('row-1', 'issue-1', ?, 'main', 0, 1, 0, ?, ?)`,
      )
      .run(LIB_URL, NOW, NOW);
    runMigrations(sqlite);
    sqlite.close();

    expect(instructionsOf(file)['row-1']).toEqual([null, 'unknown']);
  });

  it('DDL поверх старой базы не роняет старт сервера', () => {
    const file = tempFile('legacy-then-ddl.db');
    createLegacyDb(file);
    const sqlite = open(file);
    expect(() => sqlite.exec(DDL)).not.toThrow();
    runMigrations(sqlite);
    sqlite.close();

    expect(columnNames(file)).toEqual(
      expect.arrayContaining(['run_instructions', 'run_instructions_status']),
    );
  });

  it('свежая база получает обе колонки из DDL', () => {
    const file = tempFile('fresh.db');
    const db = createDb(file);
    seedIssue(db, 'issue-1');
    seedRow(db, { id: 'row-1' });

    expect(columnNames(file)).toEqual(
      expect.arrayContaining(['run_instructions', 'run_instructions_status']),
    );
    expect(rowOf(db, 'row-1').run_instructions).toBeNull();
    expect(rowOf(db, 'row-1').run_instructions_status).toBe(
      RunInstructionsStatus.unknown,
    );
  });

  it('копия живой базы мигрируется без падения', () => {
    const source = dbPathFromEnv(process.env);
    if (!existsSync(source)) return;

    const live = new Database(source, { readonly: true, fileMustExist: true });
    const rows = live
      .prepare(
        `SELECT r.id AS id, r.issue_id AS issue, r.repository_url AS url,
                r.branch_name AS branch, r.create_mr AS create_mr,
                r.bootstrap_enabled AS bootstrap, r.dev_server AS dev_server,
                r.created_at AS created_at, r.updated_at AS updated_at
         FROM issue_repositories r ORDER BY r.rowid`,
      )
      .all() as {
      id: string;
      issue: string;
      url: string;
      branch: string;
      create_mr: number;
      bootstrap: number;
      dev_server: number;
      created_at: string;
      updated_at: string;
    }[];
    const globals = live
      .prepare(
        `SELECT id, url, clone_url, run_instructions, run_instructions_status,
                created_at, updated_at
         FROM repositories WHERE run_instructions IS NOT NULL`,
      )
      .all() as {
      id: string;
      url: string;
      clone_url: string | null;
      run_instructions: string;
      run_instructions_status: string;
      created_at: string;
      updated_at: string;
    }[];
    live.close();

    const file = tempFile('live.db');
    const sqlite = open(file);
    sqlite.exec(legacyDdl());
    const insertIssue = sqlite.prepare(
      `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
       VALUES (?, 'live', '["resolve"]', 'completed', ?, ?)`,
    );
    for (const issue of [...new Set(rows.map((row) => row.issue))]) {
      insertIssue.run(issue, NOW, NOW);
    }
    const insertRepository = sqlite.prepare(
      `INSERT INTO issue_repositories (
         id, issue_id, repository_url, branch_name, create_mr,
         bootstrap_enabled, dev_server, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of rows) {
      insertRepository.run(
        row.id,
        row.issue,
        row.url,
        row.branch,
        row.create_mr,
        row.bootstrap,
        row.dev_server,
        row.created_at,
        row.updated_at,
      );
    }
    const insertGlobal = sqlite.prepare(
      `INSERT INTO repositories (
         id, url, clone_url, run_instructions, run_instructions_status,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of globals) {
      insertGlobal.run(
        row.id,
        row.url,
        row.clone_url,
        row.run_instructions,
        row.run_instructions_status,
        row.created_at,
        row.updated_at,
      );
    }
    expect(() => runMigrations(sqlite)).not.toThrow();
    sqlite.close();
  });
});

class RecordingInstructionsStore implements RunInstructionsPort {
  readonly saved: { issueRepositoryId: string; instructions: string }[] = [];
  readonly failed: string[] = [];
  readonly reads: string[] = [];
  readonly credentialUrls: string[] = [];

  getStatus(): RunInstructionsStatus {
    return RunInstructionsStatus.unknown;
  }

  getInstructions(issueRepositoryId: string): string | null {
    this.reads.push(issueRepositoryId);
    return this.saved.at(-1)?.instructions ?? null;
  }

  getCredentials(repoUrl: string): string | null {
    this.credentialUrls.push(repoUrl);
    return null;
  }

  saveGenerated(issueRepositoryId: string, instructions: string): void {
    this.saved.push({ issueRepositoryId, instructions });
  }

  saveFailed(issueRepositoryId: string): void {
    this.failed.push(issueRepositoryId);
  }
}

class FailingInstallGitService extends FakeGitService {
  override async installDependencies(): Promise<void> {
    throw new Error('install boom');
  }
}

describe('prepareWorkspace — инструкции пишутся по id строки задачи', () => {
  const repositoriesInput = [
    { id: 'row-1', repository_url: APP_URL, base_branch: 'main' },
    { id: 'row-2', repository_url: LIB_URL, base_branch: 'develop' },
  ];

  async function prepareWith(git: FakeGitService): Promise<{
    store: RecordingInstructionsStore;
    root: string;
  }> {
    const root = mkdtempSync(join(tmpdir(), 'ir-prepare-'));
    workspaceDirs.push(root);
    const store = new RecordingInstructionsStore();
    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git,
        workspaceRoot: root,
        devops: () =>
          new FakeDevOpsAgent({ success: true, instructions: '# Run\nnpm ci' }),
        runInstructions: store,
        devServerPort: 5199,
      },
      { id: 'issue-1' },
      repositoriesInput,
    );
    return { store, root };
  }

  it('кэш пишет в ту строку, чей workspace обработан', async () => {
    const git = new FakeGitService();
    const { store } = await prepareWith(git);

    expect(store.saved).toEqual([
      { issueRepositoryId: 'row-1', instructions: '# Run\nnpm ci' },
      { issueRepositoryId: 'row-2', instructions: '# Run\nnpm ci' },
    ]);
    expect(store.reads).toEqual(['row-1', 'row-2']);
    expect(store.credentialUrls).toEqual([APP_URL, LIB_URL]);
  });

  it('id строки попадает в git.prepare тем же порядком, что и в стор', async () => {
    const git = new FakeGitService();
    await prepareWith(git);

    expect(
      git.prepares[0].repositories.map((repo) => repo.repository_url),
    ).toEqual([APP_URL, LIB_URL]);
    expect(
      git.prepares[0].repositories.map((repo) => repo.base_branch),
    ).toEqual(['main', 'develop']);
  });

  it('упавший install помечает failed те же id', async () => {
    const git = new FailingInstallGitService();
    const store = new RecordingInstructionsStore();
    const root = mkdtempSync(join(tmpdir(), 'ir-prepare-fail-'));
    workspaceDirs.push(root);

    await expect(
      prepareWorkspace(
        {
          container: new FakeContainerController(),
          git,
          workspaceRoot: root,
          devops: () =>
            new FakeDevOpsAgent({ success: true, instructions: '# Run' }),
          runInstructions: store,
          devServerPort: 5199,
        },
        { id: 'issue-1' },
        repositoriesInput,
      ),
    ).rejects.toThrow('install boom');

    expect(store.failed).toEqual(['row-1', 'row-2']);
  });
});
