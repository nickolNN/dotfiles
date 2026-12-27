import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findSessionFile, readSessionFile } from '../src/pi/session-file';

const roots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function forceGc(): void {
  setFlagsFromString('--expose-gc');
  runInNewContext('gc')();
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'issue-resolver-session-file-'));
  roots.push(root);
  return root;
}

function header(id: string): string {
  return JSON.stringify({
    type: 'session',
    version: 3,
    id,
    timestamp: '2026-11-03T10:36:15.059Z',
    cwd: '/workspaces/issue-1',
  });
}

function writeSession(dir: string, name: string, id: string, body = ''): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `${header(id)}\n${body}`);
  return path;
}

async function collect(path: string): Promise<unknown[]> {
  const reader = readSessionFile(path);
  const entries: unknown[] = [];
  for await (const entry of reader.entries) entries.push(entry);
  return entries;
}

beforeEach(() => {
  for (const key of ['PI_SESSION_DIR', 'PI_STEP_SESSION_DIR', 'PI_CODING_AGENT_DIR']) {
    savedEnv[key] = process.env[key];
  }
  process.env.PI_SESSION_DIR = tempRoot();
  process.env.PI_STEP_SESSION_DIR = '1';
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('findSessionFile', () => {
  it('находит файл по stepRunId: имя содержит id, заголовок подтверждает', async () => {
    const dir = join(process.env.PI_SESSION_DIR!, 'issue-i1');
    const path = writeSession(dir, '2026-11-03T10-36-15-059Z_run.abc.jsonl', 'run.abc');
    const found = await findSessionFile({ issueId: 'i1', stepRunId: 'abc' });
    expect(found).toEqual({ path, sessionId: 'run.abc', source: 'live' });
  });

  it('отклоняет файл, у которого id в заголовке не совпадает с искомым', async () => {
    const dir = join(process.env.PI_SESSION_DIR!, 'issue-i1');
    writeSession(dir, '2026-11-03T10-36-15-059Z_run.abc.s1.w0.jsonl', 'run.abc.s1.w0');
    const found = await findSessionFile({ issueId: 'i1', stepRunId: 'abc' });
    expect(found).toBeUndefined();
  });

  it('при нескольких совпадениях выбирает самый свежий файл', async () => {
    const dir = join(process.env.PI_SESSION_DIR!, 'issue-i1');
    const older = writeSession(dir, '2026-11-03T10-36-15-059Z_run.abc.jsonl', 'run.abc');
    const newer = writeSession(dir, '2026-11-04T09-00-00-000Z_run.abc.jsonl', 'run.abc');
    utimesSync(older, new Date('2026-11-03T10:00:00Z'), new Date('2026-11-03T10:00:00Z'));
    utimesSync(newer, new Date('2026-11-04T09:00:00Z'), new Date('2026-11-04T09:00:00Z'));
    const found = await findSessionFile({ issueId: 'i1', stepRunId: 'abc' });
    expect(found?.path).toBe(newer);
  });

  it('без живого файла находит архивную копию в reports/*', async () => {
    const wsRoot = tempRoot();
    const stamp = '2026-11-05T12-00-00-000Z';
    const path = writeSession(
      join(wsRoot, 'i1', 'reports', stamp),
      '2026-11-03T10-36-15-059Z_run.abc.jsonl',
      'run.abc',
    );
    const found = await findSessionFile({
      issueId: 'i1',
      stepRunId: 'abc',
      workspaceRoot: wsRoot,
    });
    expect(found).toEqual({ path, sessionId: 'run.abc', source: 'archive' });
  });

  it('живой файл важнее архивного', async () => {
    const wsRoot = tempRoot();
    const liveDir = join(process.env.PI_SESSION_DIR!, 'issue-i1');
    const live = writeSession(liveDir, '2026-11-03T10-36-15-059Z_run.abc.jsonl', 'run.abc');
    writeSession(
      join(wsRoot, 'i1', 'reports', 'stamp'),
      '2026-11-03T10-36-15-059Z_run.abc.jsonl',
      'run.abc',
    );
    const found = await findSessionFile({
      issueId: 'i1',
      stepRunId: 'abc',
      workspaceRoot: wsRoot,
    });
    expect(found).toEqual({ path: live, sessionId: 'run.abc', source: 'live' });
  });

  it('ищет по полному sessionId, включая issue-уровень', async () => {
    const dir = join(process.env.PI_SESSION_DIR!, 'issue-i1');
    const path = writeSession(dir, '2026-11-03T10-36-15-059Z_issue.i1.devops.jsonl', 'issue.i1.devops');
    const found = await findSessionFile({ issueId: 'i1', sessionId: 'issue.i1.devops' });
    expect(found?.path).toBe(path);
  });

  it('нет файла — undefined', async () => {
    const found = await findSessionFile({ issueId: 'i1', stepRunId: 'abc' });
    expect(found).toBeUndefined();
  });

  it('выключенный каталог сессий не мешает архивному поиску', async () => {
    process.env.PI_STEP_SESSION_DIR = 'off';
    const wsRoot = tempRoot();
    const path = writeSession(
      join(wsRoot, 'i1', 'reports', 'stamp'),
      '2026-11-03T10-36-15-059Z_run.abc.jsonl',
      'run.abc',
    );
    const found = await findSessionFile({
      issueId: 'i1',
      stepRunId: 'abc',
      workspaceRoot: wsRoot,
    });
    expect(found?.source).toBe('archive');
    expect(found?.path).toBe(path);
  });
});

describe('readSessionFile', () => {
  it('U+2028 и U+2029 внутри JSON-строки не разрывают запись', async () => {
    const root = tempRoot();
    const entry = { type: 'message', id: 'a1', parentId: null, message: { role: 'user', content: 'до\u2028середину\u2029после' } };
    const path = join(root, 's.jsonl');
    writeFileSync(path, `${JSON.stringify(entry)}\n`);
    const entries = await collect(path);
    expect(entries).toEqual([entry]);
  });

  it('CRLF допускается, CR срезается', async () => {
    const root = tempRoot();
    const path = join(root, 's.jsonl');
    writeFileSync(path, `${header('run.abc')}\r\n{"type":"custom","id":"c1"}\r\n`);
    const entries = await collect(path);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toEqual({ type: 'custom', id: 'c1' });
  });

  it('неполная последняя строка без LF всё равно отдаётся', async () => {
    const root = tempRoot();
    const path = join(root, 's.jsonl');
    writeFileSync(path, `${header('run.abc')}\n{"type":"custom","id":"tail"}`);
    const entries = await collect(path);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toEqual({ type: 'custom', id: 'tail' });
  });

  it('битые строки пропускаются и считаются, пустые не считаются', async () => {
    const root = tempRoot();
    const path = join(root, 's.jsonl');
    writeFileSync(
      path,
      `${header('run.abc')}\nnot json\n\n{"type":"custom","id":"c1"}\n{broken\n`,
    );
    const reader = readSessionFile(path);
    const entries: unknown[] = [];
    for await (const entry of reader.entries) entries.push(entry);
    expect(entries).toHaveLength(2);
    expect(reader.malformedLineCount).toBe(2);
  });

  it('20 МБ читается с постоянным расходом памяти', async () => {
    const root = tempRoot();
    const path = join(root, 'big.jsonl');
    const line = `${JSON.stringify({
      type: 'message',
      id: 'x'.repeat(8),
      parentId: null,
      timestamp: '2026-11-03T10:36:15.059Z',
      message: { role: 'user', content: 'ы'.repeat(60), timestamp: 1733234401000 },
    })}\n`;
    const count = Math.ceil((20 * 1024 * 1024) / Buffer.byteLength(line));
    writeFileSync(path, line.repeat(count));
    forceGc();
    const before = process.memoryUsage().heapUsed;
    const reader = readSessionFile(path);
    let seen = 0;
    for await (const entry of reader.entries) {
      expect(entry.type).toBe('message');
      seen += 1;
    }
    forceGc();
    const growth = process.memoryUsage().heapUsed - before;
    expect(seen).toBe(count);
    expect(reader.malformedLineCount).toBe(0);
    expect(growth).toBeLessThan(32 * 1024 * 1024);
  });
});