import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { issues, stepRuns } from '../src/db/schema';
import { stepRunSessionRoutes } from '../src/routes/step-run-session';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    createReadStream: vi.fn(actual.createReadStream),
  };
});

const SESSION_ROUTE = '/issue-resolver/api/v1/step-runs/sr1/session';

const openApps: Array<{ close: () => Promise<void> }> = [];
const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'issue-resolver-step-session-'));
  tempDirs.push(dir);
  return dir;
}

function seedIssue(db: Db, issueId: string): void {
  const now = new Date().toISOString();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Задача с сессией шага',
      desired_result: 'html',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'completed',
      created_at: now,
      updated_at: now,
    })
    .run();
}

function seedStepRun(db: Db, issueId: string): void {
  const now = new Date().toISOString();
  db.insert(stepRuns)
    .values({
      id: 'sr1',
      issue_id: issueId,
      iteration_id: null,
      step: 'resolve',
      attempt: 1,
      status: 'success',
      context: '',
      feedback: null,
      created_at: now,
      updated_at: now,
    })
    .run();
}

function writeSessionFile(dir: string, sessionId: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026-11-03T10-36-15-059Z_${sessionId}.jsonl`);
  const header = JSON.stringify({
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: '2026-11-03T10:36:15.059Z',
    cwd: '/workspaces/issue-1',
  });
  writeFileSync(path, `${header}\n${body}`);
  return path;
}

const ENTRIES_BODY =
  '{"type":"message","id":"a1","parentId":null,"message":{"role":"user","content":"привет"}}\n' +
  '{"type":"custom","id":"c1","parentId":"a1","customType":"ext","data":{"n":1}}\n';

beforeEach(() => {
  for (const key of ['PI_SESSION_DIR', 'PI_STEP_SESSION_DIR']) {
    savedEnv[key] = process.env[key];
  }
  process.env.PI_STEP_SESSION_DIR = '1';
  vi.mocked(createReadStream).mockClear();
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('GET /step-runs/:id/session', () => {
  it('отдаёт NDJSON с диска: байты равны записям файла, заголовки на месте', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const wsRoot = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: wsRoot });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    seedStepRun(db, 'issue-1');
    const path = writeSessionFile(
      join(sessionsRoot, 'issue-issue-1'),
      'run.sr1',
      ENTRIES_BODY,
    );

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['x-session-source']).toBe('live');
    const expected = `${JSON.stringify({
      type: 'session',
      version: 3,
      id: 'run.sr1',
      timestamp: '2026-11-03T10:36:15.059Z',
      cwd: '/workspaces/issue-1',
    })}\n${ENTRIES_BODY}`;
    expect(res.body).toBe(expected);
    expect(vi.mocked(createReadStream)).toHaveBeenCalledWith(path);
  });

  it('битая строка в файле не попадает в ответ', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    seedStepRun(db, 'issue-1');
    writeSessionFile(
      join(sessionsRoot, 'issue-issue-1'),
      'run.sr1',
      `not json\n${ENTRIES_BODY}`,
    );

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('not json');
    expect(res.body.trim().split('\n')).toHaveLength(3);
  });

  it('архивная копия отдаётся с заголовком x-session-source: archive', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const wsRoot = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: wsRoot });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    seedStepRun(db, 'issue-1');
    writeSessionFile(
      join(wsRoot, 'issue-1', 'reports', '2026-11-05T12-00-00-000Z'),
      'run.sr1',
      ENTRIES_BODY,
    );

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-session-source']).toBe('archive');
    expect(res.body.endsWith(ENTRIES_BODY)).toBe(true);
  });

  it('issue-уровневая сессия находится по шагу, когда run.<id> нет', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    seedStepRun(db, 'issue-1');
    writeSessionFile(
      join(sessionsRoot, 'issue-issue-1'),
      'issue.issue-1.resolve',
      ENTRIES_BODY,
    );

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(200);
    expect(res.body.endsWith(ENTRIES_BODY)).toBe(true);
  });

  it('404 с понятной ошибкой, когда step run не существует', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'step run not found' });
  });

  it('404 с понятной ошибкой, когда файла сессии нет', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    seedStepRun(db, 'issue-1');

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'session file not found' });
  });

  it('обработчик стримит: в reply.send уходит async-iterable, а не буфер', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    seedIssue(db, 'issue-1');
    seedStepRun(db, 'issue-1');
    writeSessionFile(join(sessionsRoot, 'issue-issue-1'), 'run.sr1', ENTRIES_BODY);

    const app = Fastify({ logger: false });
    openApps.push(app);
    let captured: unknown;
    app.addHook('onSend', async (_request, _reply, payload) => {
      captured = payload;
      return payload;
    });
    await stepRunSessionRoutes(app, db, await makeTempDir());
    await app.ready();

    const res = await app.inject({ method: 'GET', url: SESSION_ROUTE });

    expect(res.statusCode).toBe(200);
    expect(typeof captured).toBe('object');
    expect(
      typeof (captured as AsyncIterable<unknown>)[Symbol.asyncIterator],
    ).toBe('function');
    expect(typeof (captured as { pipe?: unknown }).pipe).toBe('function');
    expect(Buffer.isBuffer(captured)).toBe(false);
    expect(typeof captured).not.toBe('string');
  });
});