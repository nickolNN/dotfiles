import type Database from 'better-sqlite3';
import { isSameRepository } from '@issue-resolver/shared';
import {
  ISSUE_COLUMNS,
  ISSUE_REPOSITORY_COLUMNS,
  ITERATION_COLUMNS,
  REPOSITORY_COLUMNS,
  RETRO_RUN_COLUMNS,
  STEP_OUTPUT_COLUMNS,
  STEP_RUN_COLUMNS,
  type ColumnMigration,
} from './column-migrations';
import { STEP_RUN_UNIQUE_INDEXES } from './ddl';
import { migrateReportStepToManager } from './report-manager-migration';
import { migrateStepRunSessions } from '../pi/session-migrate';
import { localWorkspaceRootFromEnv } from '../workspace/paths';

function columnsOf(sqlite: Database.Database, table: string): Set<string> {
  return new Set(
    (sqlite.pragma(`table_info(${table})`) as { name: string }[]).map(
      (column) => column.name,
    ),
  );
}

function applyColumnMigrations(
  sqlite: Database.Database,
  table: string,
  migrations: readonly ColumnMigration[],
): void {
  const columns = columnsOf(sqlite, table);
  for (const migration of migrations) {
    if (columns.has(migration.column)) continue;
    if (migration.rename && columns.has(migration.rename.from)) {
      sqlite.exec(migration.rename.sql);
      continue;
    }
    sqlite.exec(migration.add);
  }
}

const DEV_SERVER_INDEX = `
CREATE UNIQUE INDEX IF NOT EXISTS issue_repositories_dev_server_unique
  ON issue_repositories(issue_id) WHERE dev_server = 1;
`;

function backfillIssueRepositoryInstructions(sqlite: Database.Database): void {
  const rows = sqlite
    .prepare(
      `SELECT id, repository_url FROM issue_repositories
       WHERE run_instructions IS NULL AND run_instructions_status = 'unknown'`,
    )
    .all() as { id: string; repository_url: string }[];
  if (rows.length === 0) return;

  const sources = sqlite
    .prepare(
      `SELECT url, clone_url, run_instructions, run_instructions_status
       FROM repositories WHERE run_instructions IS NOT NULL`,
    )
    .all() as {
    url: string;
    clone_url: string | null;
    run_instructions: string;
    run_instructions_status: string;
  }[];
  if (sources.length === 0) return;

  const write = sqlite.prepare(
    'UPDATE issue_repositories SET run_instructions = ?, run_instructions_status = ? WHERE id = ?',
  );
  for (const row of rows) {
    const source = sources.find(
      (candidate) =>
        isSameRepository(candidate.url, row.repository_url) ||
        (candidate.clone_url !== null &&
          isSameRepository(candidate.clone_url, row.repository_url)),
    );
    if (source) {
      write.run(source.run_instructions, source.run_instructions_status, row.id);
    }
  }
}

function ensureDevServerColumn(sqlite: Database.Database): void {
  if (!columnsOf(sqlite, 'issue_repositories').has('dev_server')) {
    sqlite.exec(
      'ALTER TABLE issue_repositories ADD COLUMN dev_server INTEGER NOT NULL DEFAULT 0',
    );
    sqlite.exec(`
UPDATE issue_repositories
SET dev_server = 1
WHERE rowid IN (
  SELECT MIN(rowid) FROM issue_repositories
  WHERE bootstrap_enabled IS NOT 0
  GROUP BY issue_id
)`);
  }
  sqlite.exec(DEV_SERVER_INDEX);
}

function ensureStepRunIssueColumn(sqlite: Database.Database): void {
  const columns = sqlite.pragma('table_info(step_runs)') as {
    name: string;
    notnull: number;
  }[];
  const byName = new Map(columns.map((column) => [column.name, column]));
  const iterationNotNull = byName.get('iteration_id')?.notnull === 1;
  if (byName.has('issue_id') && !iterationNotNull) return;

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN');
    sqlite.exec(`
CREATE TABLE step_runs_rebuilt (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  iteration_id TEXT REFERENCES iterations(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  context TEXT NOT NULL,
  feedback TEXT,
  events TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);
    sqlite.exec(`
INSERT INTO step_runs_rebuilt
  (id, issue_id, iteration_id, step, attempt, status, context, feedback, events, created_at, updated_at)
SELECT s.id, COALESCE(i.issue_id, ''), s.iteration_id, s.step, s.attempt, s.status, s.context, s.feedback,
       COALESCE(s.events, '[]'), s.created_at, s.updated_at
FROM step_runs s LEFT JOIN iterations i ON i.id = s.iteration_id`);
    sqlite.exec('DROP TABLE step_runs');
    sqlite.exec('ALTER TABLE step_runs_rebuilt RENAME TO step_runs');
    sqlite.exec('DROP INDEX IF EXISTS step_runs_iteration_id_step_attempt_unique');
    sqlite.exec(STEP_RUN_UNIQUE_INDEXES);
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

const EVENTS_COLUMNS = [
  { table: 'step_runs', drop: 'ALTER TABLE step_runs DROP COLUMN events' },
  {
    table: 'step_outputs',
    drop: 'ALTER TABLE step_outputs DROP COLUMN events',
  },
  {
    table: 'manager_chats',
    drop: 'ALTER TABLE manager_chats DROP COLUMN events',
  },
  { table: 'retro_runs', drop: 'ALTER TABLE retro_runs DROP COLUMN events' },
] as const;

function convertAndDropSessionEvents(sqlite: Database.Database): void {
  const pending = EVENTS_COLUMNS.filter(({ table }) =>
    columnsOf(sqlite, table).has('events'),
  );
  if (pending.length === 0) return;
  const report = migrateStepRunSessions(sqlite, {
    write: true,
    workspaceRoot: localWorkspaceRootFromEnv(process.env),
  });
  if (report.migrated > 0) {
    console.log(
      'session events migration: migrated %d, skipped %d, bytes %d',
      report.migrated,
      report.skippedExisting + report.skippedEmpty,
      report.bytesWritten,
    );
  }
  if (report.errors.length > 0) {
    console.error(
      'session events migration: %d rows failed to convert, their blobs are dropped',
      report.errors.length,
      report.errors,
    );
  }
  for (const { drop } of pending) {
    sqlite.exec(drop);
  }
}

export function runMigrations(sqlite: Database.Database): void {
  applyColumnMigrations(sqlite, 'iterations', ITERATION_COLUMNS);
  applyColumnMigrations(sqlite, 'issues', ISSUE_COLUMNS);
  applyColumnMigrations(sqlite, 'issue_repositories', ISSUE_REPOSITORY_COLUMNS);
  ensureDevServerColumn(sqlite);
  backfillIssueRepositoryInstructions(sqlite);
  applyColumnMigrations(sqlite, 'retro_runs', RETRO_RUN_COLUMNS);
  applyColumnMigrations(sqlite, 'step_runs', STEP_RUN_COLUMNS);
  ensureStepRunIssueColumn(sqlite);
  sqlite.exec('DROP INDEX IF EXISTS step_runs_iteration_id_step_attempt_unique');
  sqlite.exec(STEP_RUN_UNIQUE_INDEXES);
  applyColumnMigrations(sqlite, 'step_outputs', STEP_OUTPUT_COLUMNS);
  applyColumnMigrations(sqlite, 'repositories', REPOSITORY_COLUMNS);
  migrateReportStepToManager(sqlite);
  convertAndDropSessionEvents(sqlite);
}
