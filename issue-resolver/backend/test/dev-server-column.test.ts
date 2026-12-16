import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/client';
import { DDL } from '../src/db/ddl';
import { dbPathFromEnv } from '../src/db/paths';
import { runMigrations } from '../src/db/migrations';
import { issueRepositories, issues } from '../src/db/schema';
import { toIssue } from '../src/issues/mapper';
import {
  listIssueRepositories,
  setDevServerExclusive,
} from '../src/repositories/issue-repositories.repo';

const NOW = '2026-12-03T00:00:00Z';
const INDEX_NAME = 'issue_repositories_dev_server_unique';

let dir: string | undefined;

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function tempFile(name: string): string {
  dir ??= mkdtempSync(join(tmpdir(), 'ir-dev-server-'));
  return join(dir, name);
}

function open(file: string): Database.Database {
  const sqlite = new Database(file);
  sqlite.pragma('foreign_keys = ON');
  return sqlite;
}

function devServerFlags(file: string): [string, number][] {
  const sqlite = open(file);
  try {
    return (
      sqlite
        .prepare('SELECT id, dev_server FROM issue_repositories ORDER BY rowid')
        .all() as { id: string; dev_server: number }[]
    ).map((row) => [row.id, row.dev_server]);
  } finally {
    sqlite.close();
  }
}

function indexNames(file: string): string[] {
  const sqlite = open(file);
  try {
    return (
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'issue_repositories'",
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
  } finally {
    sqlite.close();
  }
}

interface LegacyRow {
  id: string;
  issue: string;
  bootstrap: 0 | 1;
}

function legacyDdl(): string {
  const withoutColumn = DDL.replace(
    /^  dev_server INTEGER NOT NULL DEFAULT 0,\n/gm,
    '',
  );
  const withoutIndex = withoutColumn.replace(
    /^CREATE UNIQUE INDEX IF NOT EXISTS issue_repositories_dev_server_unique\n  ON issue_repositories\(issue_id\) WHERE dev_server = 1;\n/gm,
    '',
  );
  const table = withoutIndex.match(
    /CREATE TABLE IF NOT EXISTS issue_repositories \([\s\S]*?\n\);/,
  )?.[0];
  if (!table || table.includes('dev_server')) {
    throw new Error('DDL no longer matches the legacy issue_repositories shape');
  }
  return withoutIndex;
}

function createLegacyDb(file: string, rows: LegacyRow[]): void {
  const sqlite = open(file);
  sqlite.exec(legacyDdl());

  const insertIssue = sqlite.prepare(
    `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
     VALUES (?, ?, '["resolve"]', 'completed', ?, ?)`,
  );
  const insertRepository = sqlite.prepare(
    `INSERT INTO issue_repositories (
       id, issue_id, repository_url, branch_name, create_mr,
       bootstrap_enabled, created_at, updated_at
     ) VALUES (?, ?, ?, 'main', 0, ?, ?, ?)`,
  );

  for (const issue of [...new Set(rows.map((row) => row.issue))]) {
    insertIssue.run(issue, `legacy ${issue}`, NOW, NOW);
  }
  for (const row of rows) {
    insertRepository.run(
      row.id,
      row.issue,
      `https://git.example.com/acme/${row.id}.git`,
      row.bootstrap,
      NOW,
      NOW,
    );
  }

  sqlite.close();
}

function migratedFlags(name: string, rows: LegacyRow[]): [string, number][] {
  const file = tempFile(name);
  createLegacyDb(file, rows);

  const sqlite = open(file);
  runMigrations(sqlite);
  sqlite.close();

  return devServerFlags(file);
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

function seedRepository(
  db: Db,
  row: {
    id: string;
    issue: string;
    bootstrapEnabled?: boolean;
    devServer?: boolean;
  },
): void {
  db.insert(issueRepositories)
    .values({
      id: row.id,
      issue_id: row.issue,
      repository_url: `https://git.example.com/acme/${row.id}.git`,
      branch_name: 'main',
      create_mr: false,
      bootstrap_enabled: row.bootstrapEnabled ?? true,
      dev_server: row.devServer ?? false,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function flagsOf(db: Db): Record<string, boolean> {
  return Object.fromEntries(
    db
      .select({
        id: issueRepositories.id,
        dev_server: issueRepositories.dev_server,
      })
      .from(issueRepositories)
      .orderBy(issueRepositories.id)
      .all()
      .map((row) => [row.id, row.dev_server] as [string, boolean]),
  );
}

function updatedAtOf(db: Db, id: string): string | undefined {
  return db
    .select({ updated_at: issueRepositories.updated_at })
    .from(issueRepositories)
    .where(eq(issueRepositories.id, id))
    .get()?.updated_at;
}

function issueRow(db: Db, id: string) {
  const row = db.select().from(issues).where(eq(issues.id, id)).get();
  if (!row) {
    throw new Error(`issue not found: ${id}`);
  }
  return row;
}

describe('dev_server — миграция колонки точки входа', () => {
  it('засевает ровно первого кандидата задачи по rowid', () => {
    expect(
      migratedFlags('seed.db', [
        { id: 'r1', issue: 'issue-1', bootstrap: 1 },
        { id: 'r2', issue: 'issue-1', bootstrap: 1 },
        { id: 'r3', issue: 'issue-1', bootstrap: 0 },
        { id: 'r4', issue: 'issue-2', bootstrap: 1 },
      ]),
    ).toEqual([
      ['r1', 1],
      ['r2', 0],
      ['r3', 0],
      ['r4', 1],
    ]);
  });

  it('задача без bootstrap-строк остаётся с нулями', () => {
    expect(
      migratedFlags('no-candidate.db', [
        { id: 'r1', issue: 'issue-1', bootstrap: 0 },
        { id: 'r2', issue: 'issue-1', bootstrap: 0 },
      ]),
    ).toEqual([
      ['r1', 0],
      ['r2', 0],
    ]);
  });

  it('засевается минимальный rowid среди кандидатов задачи', () => {
    expect(
      migratedFlags('order.db', [
        { id: 'r1', issue: 'issue-1', bootstrap: 0 },
        { id: 'r2', issue: 'issue-1', bootstrap: 0 },
        { id: 'r3', issue: 'issue-1', bootstrap: 1 },
      ]),
    ).toEqual([
      ['r1', 0],
      ['r2', 0],
      ['r3', 1],
    ]);
  });

  it('повторная миграция сохраняет выбор точки входа', () => {
    const file = tempFile('idempotent.db');
    createLegacyDb(file, [
      { id: 'r1', issue: 'issue-1', bootstrap: 1 },
      { id: 'r2', issue: 'issue-1', bootstrap: 1 },
    ]);

    const migrated = open(file);
    runMigrations(migrated);
    migrated
      .prepare('UPDATE issue_repositories SET dev_server = ? WHERE id = ?')
      .run(0, 'r1');
    migrated
      .prepare('UPDATE issue_repositories SET dev_server = ? WHERE id = ?')
      .run(1, 'r2');
    migrated.close();

    const reopened = open(file);
    expect(() => runMigrations(reopened)).not.toThrow();
    reopened.close();

    expect(devServerFlags(file)).toEqual([
      ['r1', 0],
      ['r2', 1],
    ]);
  });

  it('копия живой базы: ровно первый кандидат задачи, других вариантов нет', () => {
    const source = dbPathFromEnv(process.env);
    if (!existsSync(source)) return;

    const live = new Database(source, { readonly: true, fileMustExist: true });
    const before = live
      .prepare(
        `SELECT r.id id, r.issue_id issue, r.bootstrap_enabled bootstrap
         FROM issue_repositories r ORDER BY r.rowid`,
      )
      .all() as { id: string; issue: string; bootstrap: number }[];
    live.close();

    const file = tempFile('live.db');
    const sqlite = open(file);
    sqlite.exec(legacyDdl());
    const insertIssue = sqlite.prepare(
      `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
       VALUES (?, 'live copy', '["resolve"]', 'completed', ?, ?)`,
    );
    const insertRepository = sqlite.prepare(
      `INSERT INTO issue_repositories (
         id, issue_id, repository_url, branch_name, create_mr,
         bootstrap_enabled, created_at, updated_at
       ) VALUES (?, ?, ?, 'main', 0, ?, ?, ?)`,
    );
    for (const issue of [...new Set(before.map((row) => row.issue))]) {
      insertIssue.run(issue, NOW, NOW);
    }
    for (const row of before) {
      insertRepository.run(
        row.id,
        row.issue,
        `https://git.example.com/acme/live-${row.id}.git`,
        row.bootstrap,
        NOW,
        NOW,
      );
    }
    sqlite.close();

    const migrated = open(file);
    runMigrations(migrated);
    migrated.close();

    const after = open(file);
    const flags = after
      .prepare(
        `SELECT id, issue_id issue, dev_server dev_server, bootstrap_enabled bootstrap
         FROM issue_repositories ORDER BY rowid`,
      )
      .all() as { id: string; issue: string; dev_server: number; bootstrap: number }[];
    after.close();

    for (const issue of [...new Set(flags.map((row) => row.issue))]) {
      const rows = flags.filter((row) => row.issue === issue);
      const candidates = rows.filter((row) => row.bootstrap !== 0);
      expect(rows.filter((row) => row.dev_server === 1).map((row) => row.id)).toEqual(
        candidates.length > 0 ? [candidates[0].id] : [],
      );
    }
  });

  it('DDL поверх базы без колонки не роняет старт сервера', () => {
    const file = tempFile('legacy-then-ddl.db');
    createLegacyDb(file, [
      { id: 'r1', issue: 'issue-1', bootstrap: 1 },
      { id: 'r2', issue: 'issue-1', bootstrap: 0 },
    ]);

    const sqlite = open(file);
    expect(() => sqlite.exec(DDL)).not.toThrow();
    runMigrations(sqlite);
    sqlite.close();

    expect(indexNames(file)).toContain(INDEX_NAME);
    expect(devServerFlags(file)).toEqual([
      ['r1', 1],
      ['r2', 0],
    ]);
  });

  it('seed считает строку с NULL bootstrap кандидатом', () => {
    const file = tempFile('null-bootstrap.db');
    const sqlite = open(file);
    sqlite.exec(
      legacyDdl().replace(
        /(CREATE TABLE IF NOT EXISTS issue_repositories [\s\S]*?)bootstrap_enabled INTEGER NOT NULL DEFAULT 1,/,
        '$1bootstrap_enabled INTEGER,',
      ),
    );
    sqlite
      .prepare(
        `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
         VALUES ('issue-1', 'legacy', '["resolve"]', 'completed', ?, ?)`,
      )
      .run(NOW, NOW);
    const insertRepository = sqlite.prepare(
      `INSERT INTO issue_repositories (
         id, issue_id, repository_url, branch_name, create_mr,
         bootstrap_enabled, created_at, updated_at
       ) VALUES (?, ?, ?, 'main', 0, ?, ?, ?)`,
    );
    insertRepository.run('r1', 'issue-1', 'https://git.example.com/acme/one.git', null, NOW, NOW);
    insertRepository.run('r2', 'issue-1', 'https://git.example.com/acme/two.git', 0, NOW, NOW);
    runMigrations(sqlite);
    sqlite.close();

    expect(devServerFlags(file)).toEqual([
      ['r1', 1],
      ['r2', 0],
    ]);
  });

  it('частичный индекс отвергает вторую точку входа той же задачи', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1', devServer: true });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });

    expect(() =>
      db
        .update(issueRepositories)
        .set({ dev_server: true })
        .where(eq(issueRepositories.id, 'r2'))
        .run(),
    ).toThrow(/UNIQUE/);

    expect(flagsOf(db)).toEqual({ r1: true, r2: false });
  });

  it('частичный индекс допускает по одной точке входа на задачу', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedIssue(db, 'issue-2');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });
    seedRepository(db, { id: 'r2', issue: 'issue-2' });

    db.update(issueRepositories)
      .set({ dev_server: true })
      .where(eq(issueRepositories.id, 'r1'))
      .run();
    expect(() =>
      db
        .update(issueRepositories)
        .set({ dev_server: true })
        .where(eq(issueRepositories.id, 'r2'))
        .run(),
    ).not.toThrow();

    expect(flagsOf(db)).toEqual({ r1: true, r2: true });
  });

  it('свежая база получает колонку и частичный индекс', () => {
    const file = tempFile('fresh.db');
    const db = createDb(file);
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });

    expect(indexNames(file)).toContain(INDEX_NAME);
    expect(devServerFlags(file)).toEqual([['r1', 0]]);
  });
});

describe('dev_server — setDevServerExclusive', () => {
  it('ставит флаг выбранной строке и снимает с остальных', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1', devServer: true });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });

    setDevServerExclusive(db, 'issue-1', 'r2', NOW);

    expect(flagsOf(db)).toEqual({ r1: false, r2: true });
  });

  it('переход между строками не оставляет двух флагов', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1', devServer: true });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });
    seedRepository(db, { id: 'r3', issue: 'issue-1' });

    setDevServerExclusive(db, 'issue-1', 'r3', NOW);

    expect(flagsOf(db)).toEqual({ r1: false, r2: false, r3: true });
  });

  it('работает внутри чужой транзакции', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1', devServer: true });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });

    db.transaction((tx) => {
      setDevServerExclusive(tx, 'issue-1', 'r2', NOW);
      expect(flagsOf(tx)).toEqual({ r1: false, r2: true });
    });

    expect(flagsOf(db)).toEqual({ r1: false, r2: true });
  });

  it('откат транзакции не оставляет точку входа', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1', devServer: true });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });

    expect(() =>
      db.transaction((tx) => {
        setDevServerExclusive(tx, 'issue-1', 'r2', NOW);
        throw new Error('rollback');
      }),
    ).toThrow(/rollback/);

    expect(flagsOf(db)).toEqual({ r1: true, r2: false });
  });

  it('null снимает флаг со всех строк задачи', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1', devServer: true });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });

    setDevServerExclusive(db, 'issue-1', null, NOW);

    expect(flagsOf(db)).toEqual({ r1: false, r2: false });
  });

  it('не трогает другие задачи и обновляет updated_at', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedIssue(db, 'issue-2');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });
    seedRepository(db, { id: 'r3', issue: 'issue-2', devServer: true });
    db.update(issueRepositories)
      .set({ updated_at: '2026-01-01T00:00:00Z' })
      .where(eq(issueRepositories.id, 'r3'))
      .run();

    setDevServerExclusive(db, 'issue-1', 'r1', '2026-05-05T00:00:00Z');

    expect(flagsOf(db)).toEqual({ r1: true, r2: false, r3: true });
    expect(updatedAtOf(db, 'r1')).toBe('2026-05-05T00:00:00Z');
    expect(updatedAtOf(db, 'r3')).toBe('2026-01-01T00:00:00Z');
  });

  it('строка чужой задачи не становится точкой входа', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedIssue(db, 'issue-2');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });
    seedRepository(db, { id: 'r2', issue: 'issue-2', devServer: true });

    expect(() => setDevServerExclusive(db, 'issue-1', 'r2', NOW)).toThrow(/r2/);
    expect(flagsOf(db)).toEqual({ r1: false, r2: true });
  });

  it('rowId несуществующей строки не меняет флаг других задач', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });

    expect(() => setDevServerExclusive(db, 'issue-1', 'missing', NOW)).toThrow(
      /missing/,
    );
    expect(flagsOf(db)).toEqual({ r1: false });
  });

  it('listIssueRepositories отдаёт dev_server строк задачи', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });
    seedRepository(db, { id: 'r2', issue: 'issue-1', bootstrapEnabled: false });

    setDevServerExclusive(db, 'issue-1', 'r2', NOW);

    expect(listIssueRepositories(db, 'issue-1')).toEqual([
      {
        id: 'r1',
        repository_url: 'https://git.example.com/acme/r1.git',
        base_branch: 'main',
        default_branch: null,
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: false,
      },
      {
        id: 'r2',
        repository_url: 'https://git.example.com/acme/r2.git',
        base_branch: 'main',
        default_branch: null,
        create_mr: false,
        bootstrap_enabled: false,
        dev_server: true,
      },
    ]);
  });

  it('mapper отдаёт id и dev_server строки в ответе API', () => {
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedRepository(db, { id: 'r1', issue: 'issue-1' });
    seedRepository(db, { id: 'r2', issue: 'issue-1' });
    setDevServerExclusive(db, 'issue-1', 'r2', NOW);

    const issue = toIssue(db, issueRow(db, 'issue-1'), '/tmp');

    expect(issue.id).toBe('issue-1');
    expect(issue.repositories).toEqual([
      expect.objectContaining({ id: 'r1', dev_server: false }),
      expect.objectContaining({ id: 'r2', dev_server: true }),
    ]);
  });
});
