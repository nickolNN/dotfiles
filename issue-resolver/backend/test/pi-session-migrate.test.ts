import Database from 'better-sqlite3';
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionStats } from '@issue-resolver/shared';
import { DDL } from '../src/db/ddl';
import { readSessionFile } from '../src/pi/session-file';
import {
  convertStepRunEvents,
  migrateStepRunSessions,
} from '../src/pi/session-migrate';
import type {
  ConvertStepRunInput,
  LegacySessionEvent,
  MigratedMessageEntry,
  MigratedSessionLine,
} from '../src/pi/session-migrate';

const ISSUE_ID = '9b9dc59e-1831-46b4-9080-a03d72d52439';
const RUN_ID = '5f03e0b6-42dd-4d60-869f-f6bb4c6b9973';
const CREATED_AT = '2026-11-03T10:00:00Z';
const UPDATED_AT = '2026-11-03T10:10:00Z';

let root: string;
let sessionsDir: string;
let workspaceRoot: string;
let savedSessionDir: string | undefined;
let savedStepSessionDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-session-migrate-'));
  sessionsDir = join(root, 'sessions');
  workspaceRoot = join(root, 'workspaces');
  savedSessionDir = process.env.PI_SESSION_DIR;
  savedStepSessionDir = process.env.PI_STEP_SESSION_DIR;
  process.env.PI_SESSION_DIR = sessionsDir;
  delete process.env.PI_STEP_SESSION_DIR;
});

afterEach(() => {
  if (savedSessionDir === undefined) delete process.env.PI_SESSION_DIR;
  else process.env.PI_SESSION_DIR = savedSessionDir;
  if (savedStepSessionDir === undefined) delete process.env.PI_STEP_SESSION_DIR;
  else process.env.PI_STEP_SESSION_DIR = savedStepSessionDir;
  rmSync(root, { recursive: true, force: true });
});

function convert(
  events: LegacySessionEvent[],
  overrides: Partial<ConvertStepRunInput> = {},
): { lines: MigratedSessionLine[]; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};
  const lines = [
    ...convertStepRunEvents(
      {
        stepRunId: RUN_ID,
        issueId: ISSUE_ID,
        step: 'review',
        attempt: 1,
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
        cwd: join(workspaceRoot, ISSUE_ID),
        events,
        ...overrides,
      },
      dropped,
    ),
  ];
  return { lines, dropped };
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  db.exec(DDL);
  db.exec("ALTER TABLE step_runs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'");
  db.exec(
    "ALTER TABLE step_outputs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
  );
  db.prepare(
    `INSERT INTO issues (id, title, pipeline_steps, status, created_at, updated_at)
     VALUES (?, 'задача', '[]', 'open', ?, ?)`,
  ).run(ISSUE_ID, CREATED_AT, UPDATED_AT);
  return db;
}

function insertRun(
  db: Database.Database,
  options: {
    id?: string;
    issueId?: string;
    step?: string;
    events?: string;
  } = {},
): void {
  db.prepare(
    `INSERT INTO step_runs
       (id, issue_id, iteration_id, step, attempt, status, context, feedback,
        events, created_at, updated_at)
     VALUES (?, ?, NULL, ?, 1, 'done', '{}', NULL, ?, ?, ?)`,
  ).run(
    options.id ?? RUN_ID,
    options.issueId ?? ISSUE_ID,
    options.step ?? 'review',
    options.events ?? '[]',
    CREATED_AT,
    UPDATED_AT,
  );
}

function insertOutput(
  db: Database.Database,
  runId: string,
  events: string,
): void {
  db.prepare(
    `INSERT INTO step_outputs
       (id, step_run_id, report, stdout, stderr, events, stats,
        screenshots_dir, created_at, updated_at)
     VALUES (?, ?, '', '', '', ?, NULL, NULL, ?, ?)`,
  ).run(`out-${runId}`, runId, events, UPDATED_AT, UPDATED_AT);
}

const sampleEvents: LegacySessionEvent[] = [
  { type: 'thinking', thinking: 'думаю' },
  { type: 'text', text: 'ответ' },
  {
    type: 'tool_use',
    toolCallId: 'call_1',
    toolName: 'bash',
    args: { command: 'ls' },
  },
  {
    type: 'tool_result',
    toolCallId: 'call_1',
    toolName: 'bash',
    isError: false,
    durationMs: 12,
    resultText: 'файлы',
    usage: { input: 7, output: 3, cacheRead: 1, cacheWrite: 0, totalTokens: 11 },
  },
  {
    type: 'usage',
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 3, total: 128 },
    cost: {
      input: 0.1,
      output: 0.2,
      cacheRead: 0.01,
      cacheWrite: 0.02,
      total: 0.33,
    },
  },
];

function messageEntries(
  lines: MigratedSessionLine[],
): MigratedMessageEntry[] {
  return lines.filter(
    (line): line is MigratedMessageEntry => line.type === 'message',
  );
}

function assistantMessages(lines: MigratedMessageEntry[]) {
  return lines.filter((entry) => entry.message.role === 'assistant');
}

describe('convertStepRunEvents', () => {
  it('сохраняет каждый оставленный тип в канонической форме pi', () => {
    const { lines } = convert([
      ...sampleEvents,
      {
        type: 'question',
        id: 'q1',
        method: 'input',
        title: 'Вопрос',
        message: 'Текст вопроса',
      },
      { type: 'question_answered', questionId: 'q1', answer: 'Ответ пользователя' },
      {
        type: 'compaction_end',
        reason: 'threshold',
        summary: 'кратко',
        aborted: false,
        willRetry: false,
        errorMessage: null,
        tokensBefore: 5000,
        estimatedTokensAfter: 100,
      },
    ]);

    expect(lines[0]).toMatchObject({
      type: 'session',
      version: 3,
      id: `run.${RUN_ID}`,
      cwd: join(workspaceRoot, ISSUE_ID),
      timestamp: '2026-11-03T10:00:00.000Z',
    });
    expect(lines[1]).toMatchObject({
      type: 'session_info',
      parentId: null,
      name: 'review · 9b9dc59e · try 1',
    });

    const messages = messageEntries(lines);
    const first = messages[0].message;
    expect(first.role).toBe('assistant');
    if (first.role !== 'assistant') throw new Error('expected assistant');
    expect(first.content).toEqual([
      { type: 'thinking', thinking: 'думаю' },
      { type: 'text', text: 'ответ' },
      { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } },
    ]);
    expect(first.stopReason).toBe('toolUse');
    expect(first.usage.totalTokens).toBe(0);

    const toolResult = messages[1].message;
    expect(toolResult).toMatchObject({
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'файлы' }],
      isError: false,
      details: { durationMs: 12 },
    });
    if (toolResult.role !== 'toolResult') throw new Error('expected toolResult');
    expect(toolResult.usage?.totalTokens).toBe(11);

    const usageEntry = lines.find((line) => line.type === 'usage');
    expect(usageEntry).toMatchObject({
      kind: 'message',
      usage: {
        input: 100,
        output: 20,
        cacheRead: 5,
        cacheWrite: 3,
        totalTokens: 128,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
      },
    });

    const roundCall = assistantMessages(messages)[1].message;
    if (roundCall.role !== 'assistant') throw new Error('expected assistant');
    expect(roundCall.content).toEqual([
      {
        type: 'toolCall',
        id: 'q1',
        name: 'round',
        arguments: { title: 'Вопрос', body: 'Текст вопроса', method: 'input' },
      },
    ]);
    expect(messages[3].message).toMatchObject({
      role: 'toolResult',
      toolCallId: 'q1',
      toolName: 'round',
      content: [{ type: 'text', text: 'Ответ пользователя' }],
      isError: false,
    });

    const compaction = lines.find((line) => line.type === 'compaction');
    expect(compaction).toMatchObject({
      summary: 'кратко',
      tokensBefore: 5000,
      details: { reason: 'threshold' },
    });
    if (!compaction || compaction.type !== 'compaction') {
      throw new Error('expected compaction');
    }
    expect(compaction.firstKeptEntryId).toBe(compaction.id);
  });

  it('сливает блоки одного хода в одно assistant-сообщение и разделяет ходы', () => {
    const { lines } = convert([
      { type: 'text', text: 'a' },
      { type: 'tool_use', toolCallId: 'c1', toolName: 'bash', args: {} },
      {
        type: 'tool_result',
        toolCallId: 'c1',
        toolName: 'bash',
        isError: false,
        durationMs: null,
        resultText: 'r1',
      },
      { type: 'thinking', thinking: 'b' },
      { type: 'tool_use', toolCallId: 'c2', toolName: 'read', args: null },
      {
        type: 'tool_result',
        toolCallId: 'c2',
        toolName: 'read',
        isError: true,
        durationMs: null,
        resultText: 'r2',
      },
      { type: 'text', text: 'c' },
    ]);
    const assistants = assistantMessages(messageEntries(lines));
    expect(assistants).toHaveLength(3);
    expect(assistants.map((entry) => entry.message.content.length)).toEqual([
      2, 2, 1,
    ]);
    expect(
      assistants.map((entry) =>
        entry.message.role === 'assistant' ? entry.message.stopReason : null,
      ),
    ).toEqual(['toolUse', 'toolUse', 'stop']);
    const second = assistants[1].message;
    if (second.role !== 'assistant') throw new Error('expected assistant');
    expect(second.content[1]).toMatchObject({
      type: 'toolCall',
      arguments: {},
    });
  });

  it('строит валидную цепочку id/parentId и монотонные метки времени', () => {
    const { lines } = convert([
      ...sampleEvents,
      { type: 'text', text: 'финал' },
    ]);
    const entries = lines.filter(
      (line): line is Exclude<MigratedSessionLine, { type: 'session' }> =>
        line.type !== 'session',
    );
    expect(entries[0].parentId).toBeNull();
    const ids = new Set<string>();
    let previousMs = Date.parse(CREATED_AT);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      expect(entry.id).toMatch(/^[0-9a-f]{8}$/);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      if (index > 0) expect(entry.parentId).toBe(entries[index - 1].id);
      const ms = Date.parse(entry.timestamp);
      expect(ms).toBeGreaterThanOrEqual(previousMs);
      expect(ms).toBeLessThanOrEqual(Date.parse(UPDATED_AT));
      previousMs = ms;
      if (entry.type === 'message') {
        expect(entry.message.timestamp).toBe(ms);
      }
    }
  });

  it('отбрасывает транзиентные типы и считает их по типам', () => {
    const stats: SessionStats = {
      model: 'DeepSeek V4.1 Flash 1017',
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: 2,
      tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
      cost: null,
      contextUsage: null,
    };
    const { lines, dropped } = convert([
      { type: 'stats', stats },
      { type: 'tool_update', toolCallId: 'c1', toolName: 'bash', partialText: '…' },
      { type: 'text_update', contentIndex: 0, partialText: '…' },
      { type: 'thinking_update', contentIndex: 0, partialText: '…' },
      { type: 'status', key: 'goal', text: null },
      { type: 'notice', level: 'info', message: 'заметка' },
      {
        type: 'retry_start',
        kind: 'auto',
        attempt: null,
        maxAttempts: null,
        delayMs: null,
        errorMessage: null,
        source: null,
        reason: null,
      },
      { type: 'retry_end', kind: 'auto', success: true, attempt: null, finalError: null },
      { type: 'queue', steering: [], followUp: [] },
      {
        type: 'answer_model',
        model: 'deepseek-v4.1-flash-1017',
        responseModel: null,
        thinkingLevel: null,
        providerThinkingLevel: null,
      },
      { type: 'thinking_level', level: 'high' },
      { type: 'compaction_start', reason: 'threshold' },
      { type: 'text', text: 'оставить' },
    ]);
    expect(messageEntries(lines)).toHaveLength(1);
    expect(lines.some((line) => line.type === 'usage')).toBe(false);
    expect(lines.some((line) => line.type === 'compaction')).toBe(false);
    expect(dropped).toMatchObject({
      stats: 1,
      tool_update: 1,
      text_update: 1,
      thinking_update: 1,
      status: 1,
      notice: 1,
      retry_start: 1,
      retry_end: 1,
      queue: 1,
      answer_model: 1,
      thinking_level: 1,
      compaction_start: 1,
    });
    const assistant = assistantMessages(messageEntries(lines))[0].message;
    if (assistant.role !== 'assistant') throw new Error('expected assistant');
    expect(assistant.model).toBe('deepseek-v4.1-flash-1017');
  });

  it('usage без cost получает нулевую стоимость, total становится totalTokens', () => {
    const { lines } = convert([
      {
        type: 'usage',
        usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, total: 14 },
        cost: null,
      },
    ]);
    const usage = lines.find((line) => line.type === 'usage');
    if (!usage || usage.type !== 'usage') throw new Error('expected usage');
    expect(usage.usage.totalTokens).toBe(14);
    expect(usage.usage.cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    });
  });

  it('прерванная компакция не создаёт compaction-запись', () => {
    const { lines, dropped } = convert([
      { type: 'compaction_start', reason: 'threshold' },
      {
        type: 'compaction_end',
        reason: 'threshold',
        summary: null,
        aborted: true,
        willRetry: true,
        errorMessage: 'сорвано',
        tokensBefore: null,
        estimatedTokensAfter: null,
      },
    ]);
    expect(lines.some((line) => line.type === 'compaction')).toBe(false);
    expect(dropped).toEqual({ compaction_start: 1, compaction_end: 1 });
  });
});

describe('migrateStepRunSessions', () => {
  it('dry-run ничего не пишет, но считает строки и байты', async () => {
    const db = makeDb();
    insertRun(db);
    insertOutput(db, RUN_ID, JSON.stringify(sampleEvents));
    const report = migrateStepRunSessions(db, {
      write: false,
      workspaceRoot,
    });
    expect(report.migrated).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.bytesWritten).toBeGreaterThan(0);
    expect(report.entriesWritten).toBeGreaterThan(2);
    expect(existsSync(sessionsDir)).toBe(false);
    db.close();
  });

  it('write создаёт файл, который читается обратно, повтор — no-op', async () => {
    const db = makeDb();
    insertRun(db);
    insertOutput(db, RUN_ID, JSON.stringify(sampleEvents));
    const first = migrateStepRunSessions(db, {
      write: true,
      workspaceRoot,
    });
    expect(first.migrated).toBe(1);
    expect(first.skippedExisting).toBe(0);

    const dir = join(sessionsDir, `issue-${ISSUE_ID}`);
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(
      new RegExp(`^2026-11-03T10-00-00-000Z_run\\.${RUN_ID}\\.jsonl$`),
    );
    const path = join(dir, names[0]);
    const content = readFileSync(path, 'utf8');
    const mtimeMs = statSync(path).mtimeMs;

    const reader = readSessionFile(path);
    const parsed = [];
    for await (const entry of reader.entries) parsed.push(entry);
    expect(reader.malformedLineCount).toBe(0);
    const { lines } = convert(sampleEvents);
    expect(parsed).toEqual(lines);

    const second = migrateStepRunSessions(db, {
      write: true,
      workspaceRoot,
    });
    expect(second.migrated).toBe(0);
    expect(second.skippedExisting).toBe(1);
    expect(second.bytesWritten).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(content);
    expect(statSync(path).mtimeMs).toBe(mtimeMs);
    expect(readdirSync(dir)).toEqual(names);
    db.close();
  });

  it('плохие строки не валят прогон, события без output берутся из step_runs', async () => {
    const db = makeDb();
    insertRun(db, { id: 'bad-json' });
    insertOutput(db, 'bad-json', '{сломанный json');
    insertRun(db, { id: 'empty' });
    insertOutput(db, 'empty', '[]');
    insertRun(db, { id: 'no-issue', issueId: '' });
    insertOutput(db, 'no-issue', JSON.stringify(sampleEvents));
    insertRun(db, {
      id: 'run-events',
      events: JSON.stringify([{ type: 'text', text: 'из step_runs' }]),
    });
    insertRun(db, { id: 'good' });
    insertOutput(db, 'good', JSON.stringify(sampleEvents));

    const report = migrateStepRunSessions(db, {
      write: true,
      workspaceRoot,
    });
    expect(report.migrated).toBe(2);
    expect(report.skippedEmpty).toBe(1);
    expect(report.errors).toHaveLength(2);
    expect(report.errors.map((item) => item.stepRunId).sort()).toEqual([
      'bad-json',
      'no-issue',
    ]);
    const dir = join(sessionsDir, `issue-${ISSUE_ID}`);
    const names = readdirSync(dir);
    expect(names.some((name) => name.includes('run-events'))).toBe(true);
    expect(names.some((name) => name.includes('good'))).toBe(true);
    expect(names.some((name) => name.endsWith('.tmp'))).toBe(false);
    db.close();
  });

  it('devops пропускается, когда pi уже писал issue.<id>.devops сессию', async () => {
    const db = makeDb();
    insertRun(db, { step: 'devops' });
    insertOutput(db, RUN_ID, JSON.stringify(sampleEvents));
    const dir = join(sessionsDir, `issue-${ISSUE_ID}`);
    mkdirSync(dir, { recursive: true });
    const sessionId = `issue.${ISSUE_ID}.devops`;
    writeFileSync(
      join(dir, `2026-11-03T09-00-00-000Z_${sessionId}.jsonl`),
      `${JSON.stringify({
        type: 'session',
        version: 3,
        id: sessionId,
        timestamp: '2026-11-03T09:00:00.000Z',
        cwd: join(workspaceRoot, ISSUE_ID),
      })}\n`,
    );
    const report = migrateStepRunSessions(db, {
      write: true,
      workspaceRoot,
    });
    expect(report.migrated).toBe(0);
    expect(report.skippedExisting).toBe(1);
    expect(readdirSync(dir)).toHaveLength(1);
    db.close();
  });

  it('архивная сессия в reports тоже считается существующей', async () => {
    const db = makeDb();
    insertRun(db);
    insertOutput(db, RUN_ID, JSON.stringify(sampleEvents));
    const archiveDir = join(
      workspaceRoot,
      ISSUE_ID,
      'reports',
      '2026-11-03T12-00-00-000Z',
    );
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      join(archiveDir, `2026-11-03T10-00-00-000Z_run.${RUN_ID}.jsonl`),
      `${JSON.stringify({
        type: 'session',
        version: 3,
        id: `run.${RUN_ID}`,
        timestamp: '2026-11-03T10:00:00.000Z',
        cwd: join(workspaceRoot, ISSUE_ID),
      })}\n`,
    );
    const report = migrateStepRunSessions(db, {
      write: true,
      workspaceRoot,
    });
    expect(report.migrated).toBe(0);
    expect(report.skippedExisting).toBe(1);
    db.close();
  });

  it('файл с чужим id в заголовке не блокирует миграцию', async () => {
    const db = makeDb();
    insertRun(db);
    insertOutput(db, RUN_ID, JSON.stringify(sampleEvents));
    const dir = join(sessionsDir, `issue-${ISSUE_ID}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `2026-11-03T09-00-00-000Z_run.${RUN_ID}.jsonl`),
      `${JSON.stringify({
        type: 'session',
        version: 3,
        id: 'run.some-other-run',
        timestamp: '2026-11-03T09:00:00.000Z',
        cwd: join(workspaceRoot, ISSUE_ID),
      })}\n`,
    );
    const report = migrateStepRunSessions(db, {
      write: true,
      workspaceRoot,
    });
    expect(report.migrated).toBe(1);
    expect(report.skippedExisting).toBe(0);
    db.close();
  });
});