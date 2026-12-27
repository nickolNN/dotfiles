import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import { DDL } from '../src/db/ddl';
import { readSessionFile } from '../src/pi/session-file';
import type {
  PiSessionFileEntry,
  SessionMessageEntry,
} from '@issue-resolver/shared';

const ISSUE_ID = '9b9dc59e-1831-46b4-9080-a03d72d52439';
const RUN_ID = '5f03e0b6-42dd-4d60-869f-f6bb4c6b9973';
const RUN_ID_2 = '6a14f1c7-53ee-4f71-97a0-1c2d3e4f5a6b';
const CREATED_AT = '2026-12-01T10:00:00Z';
const UPDATED_AT = '2026-12-01T10:05:00Z';
const EVENTS_TABLES = [
  'step_runs',
  'step_outputs',
  'manager_chats',
  'retro_runs',
] as const;
const BLOB = JSON.stringify([{ type: 'text', text: 'ответ' }]);

let root: string;
let sessionsDir: string;
let workspaceRoot: string;
let savedSessionDir: string | undefined;
let savedStepSessionDir: string | undefined;
let savedWorkspaceRoot: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-events-drop-'));
  sessionsDir = join(root, 'sessions');
  workspaceRoot = join(root, 'workspaces');
  savedSessionDir = process.env.PI_SESSION_DIR;
  savedStepSessionDir = process.env.PI_STEP_SESSION_DIR;
  savedWorkspaceRoot = process.env.ISSUE_RESOLVER_WORKSPACE_ROOT;
  process.env.PI_SESSION_DIR = sessionsDir;
  process.env.ISSUE_RESOLVER_WORKSPACE_ROOT = workspaceRoot;
  delete process.env.PI_STEP_SESSION_DIR;
});

afterEach(() => {
  if (savedSessionDir === undefined) delete process.env.PI_SESSION_DIR;
  else process.env.PI_SESSION_DIR = savedSessionDir;
  if (savedStepSessionDir === undefined) delete process.env.PI_STEP_SESSION_DIR;
  else process.env.PI_STEP_SESSION_DIR = savedStepSessionDir;
  if (savedWorkspaceRoot === undefined) {
    delete process.env.ISSUE_RESOLVER_WORKSPACE_ROOT;
  } else {
    process.env.ISSUE_RESOLVER_WORKSPACE_ROOT = savedWorkspaceRoot;
  }
  rmSync(root, { recursive: true, force: true });
});

const LEGACY_EVENTS_DDL = [
  "ALTER TABLE step_runs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE step_outputs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE manager_chats ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE retro_runs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
];

function seedLegacy(
  file: string,
  options: { secondRun?: boolean; badJson?: boolean } = {},
): void {
  const sqlite = new Database(file);
  sqlite.exec(DDL);
  for (const sql of LEGACY_EVENTS_DDL) {
    sqlite.exec(sql);
  }
  sqlite
    .prepare(
      `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
       VALUES (?, 'Задача', '["resolve"]', 'completed', ?, ?)`,
    )
    .run(ISSUE_ID, CREATED_AT, UPDATED_AT);
  const insertRun = sqlite.prepare(
    `INSERT INTO step_runs
       (id, issue_id, iteration_id, step, attempt, status, context, feedback,
        events, created_at, updated_at)
     VALUES (?, ?, NULL, 'resolve', ?, 'success', '{}', NULL, '[]', ?, ?)`,
  );
  const insertOutput = sqlite.prepare(
    `INSERT INTO step_outputs
       (id, step_run_id, report, events, created_at, updated_at)
     VALUES (?, ?, '', ?, ?, ?)`,
  );
  insertRun.run(RUN_ID, ISSUE_ID, 1, CREATED_AT, UPDATED_AT);
  insertOutput.run(
    `out-${RUN_ID}`,
    RUN_ID,
    options.badJson ? '{сломанный json' : BLOB,
    CREATED_AT,
    UPDATED_AT,
  );
  if (options.secondRun) {
    insertRun.run(RUN_ID_2, ISSUE_ID, 2, CREATED_AT, UPDATED_AT);
    insertOutput.run(`out-${RUN_ID_2}`, RUN_ID_2, BLOB, CREATED_AT, UPDATED_AT);
  }
  sqlite
    .prepare(
      `INSERT INTO manager_chats
         (id, issue_id, question, answer, status, ask_run_id, events,
          created_at, updated_at)
       VALUES (?, ?, 'Вопрос?', 'Ответ', 'success', ?, ?, ?, ?)`,
    )
    .run(
      'chat-1',
      ISSUE_ID,
      `issue.${ISSUE_ID}.manager-ask`,
      BLOB,
      CREATED_AT,
      UPDATED_AT,
    );
  sqlite
    .prepare(
      `INSERT INTO retro_runs (id, status, events, created_at, updated_at)
       VALUES ('retro-1', 'success', ?, ?, ?)`,
    )
    .run(BLOB, CREATED_AT, UPDATED_AT);
  sqlite.close();
}

function columnsOf(file: string, table: string): string[] {
  const sqlite = new Database(file, { readonly: true });
  try {
    return (sqlite.pragma(`table_info(${table})`) as { name: string }[]).map(
      (column) => column.name,
    );
  } finally {
    sqlite.close();
  }
}

function sessionFileFor(runId: string): string {
  const dir = join(sessionsDir, `issue-${ISSUE_ID}`);
  const names = readdirSync(dir).filter((name) =>
    name.includes(`run.${runId}`),
  );
  expect(names).toHaveLength(1);
  return join(dir, names[0]);
}

async function entriesOf(path: string): Promise<PiSessionFileEntry[]> {
  const reader = readSessionFile(path);
  const entries: PiSessionFileEntry[] = [];
  for await (const entry of reader.entries) entries.push(entry);
  expect(reader.malformedLineCount).toBe(0);
  return entries;
}

describe('events columns drop on upgrade', () => {
  it('legacy blobs become pi session files, columns disappear, rows survive', async () => {
    const file = join(root, 'test.db');
    seedLegacy(file);

    createDb(file);

    const entries = await entriesOf(sessionFileFor(RUN_ID));
    expect(entries[0]).toMatchObject({
      type: 'session',
      id: `run.${RUN_ID}`,
    });
    const messageEntries = entries.filter(
      (entry): entry is SessionMessageEntry => entry.type === 'message',
    );
    expect(
      messageEntries.some(
        (entry) =>
          entry.message.role === 'assistant' &&
          entry.message.content.some(
            (block) => block.type === 'text' && block.text === 'ответ',
          ),
      ),
    ).toBe(true);

    for (const table of EVENTS_TABLES) {
      expect(columnsOf(file, table)).not.toContain('events');
    }
    const sqlite = new Database(file, { readonly: true });
    try {
      expect(
        sqlite.prepare('SELECT COUNT(*) AS n FROM step_runs').get(),
      ).toEqual({ n: 1 });
      expect(
        sqlite.prepare('SELECT COUNT(*) AS n FROM manager_chats').get(),
      ).toEqual({ n: 1 });
      expect(
        sqlite.prepare('SELECT COUNT(*) AS n FROM retro_runs').get(),
      ).toEqual({ n: 1 });
    } finally {
      sqlite.close();
    }
  });

  it('a second upgrade run is a no-op', () => {
    const file = join(root, 'test.db');
    seedLegacy(file);
    createDb(file);
    const path = sessionFileFor(RUN_ID);
    const content = readFileSync(path, 'utf8');
    const mtimeMs = statSync(path).mtimeMs;
    const names = readdirSync(join(sessionsDir, `issue-${ISSUE_ID}`));

    createDb(file);

    expect(readFileSync(path, 'utf8')).toBe(content);
    expect(statSync(path).mtimeMs).toBe(mtimeMs);
    expect(readdirSync(join(sessionsDir, `issue-${ISSUE_ID}`))).toEqual(names);
    for (const table of EVENTS_TABLES) {
      expect(columnsOf(file, table)).not.toContain('events');
    }
  });

  it('a row that already has a pi file is not overwritten', () => {
    const file = join(root, 'test.db');
    seedLegacy(file, { secondRun: true });
    const dir = join(sessionsDir, `issue-${ISSUE_ID}`);
    mkdirSync(dir, { recursive: true });
    const existing = join(dir, `2026-12-01T09-00-00-000Z_run.${RUN_ID}.jsonl`);
    const header = `${JSON.stringify({
      type: 'session',
      version: 3,
      id: `run.${RUN_ID}`,
      timestamp: '2026-12-01T09:00:00.000Z',
      cwd: join(workspaceRoot, ISSUE_ID),
    })}\n`;
    writeFileSync(existing, `${header}{"type":"custom-marker"}\n`);

    createDb(file);

    expect(readFileSync(existing, 'utf8')).toBe(
      `${header}{"type":"custom-marker"}\n`,
    );
    expect(existsSync(sessionFileFor(RUN_ID_2))).toBe(true);
  });

  it('a conversion failure is logged and does not abort the upgrade', () => {
    const file = join(root, 'test.db');
    seedLegacy(file, { secondRun: true, badJson: true });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(() => createDb(file)).not.toThrow();
      expect(existsSync(sessionFileFor(RUN_ID_2))).toBe(true);
      for (const table of EVENTS_TABLES) {
        expect(columnsOf(file, table)).not.toContain('events');
      }
      const failure = errors.mock.calls.find(([message]) =>
        String(message).includes('rows failed to convert'),
      );
      expect(failure).toBeDefined();
      expect(failure?.[1]).toBe(1);
    } finally {
      errors.mockRestore();
    }
  });

  it('PI_STEP_SESSION_DIR=off reports errors but still completes the upgrade', () => {
    const file = join(root, 'test.db');
    seedLegacy(file);
    process.env.PI_STEP_SESSION_DIR = 'off';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(() => createDb(file)).not.toThrow();
      for (const table of EVENTS_TABLES) {
        expect(columnsOf(file, table)).not.toContain('events');
      }
      expect(
        errors.mock.calls.some(([message]) =>
          String(message).includes('rows failed to convert'),
        ),
      ).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('a fresh database has no events columns', () => {
    const file = join(root, 'fresh.db');
    createDb(file);
    for (const table of EVENTS_TABLES) {
      expect(columnsOf(file, table)).not.toContain('events');
    }
    expect(existsSync(sessionsDir)).toBe(false);
  });
});
