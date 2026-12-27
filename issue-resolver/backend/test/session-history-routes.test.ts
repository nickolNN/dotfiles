import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { issues } from '../src/db/schema';
import { createRetroRun } from '../src/repositories/retro-runs.repo';
import {
  createStepRun,
  updateStepRun,
} from '../src/repositories/step-runs.repo';
import { retroSessionRoutes } from '../src/routes/retro-session';
import { PipelineStep, StepRunStatus } from '@issue-resolver/shared';

const openApps: Array<{ close: () => Promise<void> }> = [];
const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'issue-resolver-history-'));
  tempDirs.push(dir);
  return dir;
}

function seedIssue(db: Db, issueId: string): void {
  const now = new Date().toISOString();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Задача с сессией',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'completed',
      created_at: now,
      updated_at: now,
    })
    .run();
}

function writeSessionFile(dir: string, sessionId: string, body: string): void {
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
}

const ENTRIES_BODY =
  '{"type":"message","id":"a1","parentId":null,"message":{"role":"user","content":"привет"}}\n' +
  '{"type":"message","id":"a2","parentId":"a1","message":{"role":"assistant","content":[{"type":"text","text":"ответ"}]}}\n';

beforeEach(() => {
  for (const key of ['PI_SESSION_DIR', 'PI_STEP_SESSION_DIR']) {
    savedEnv[key] = process.env[key];
  }
  process.env.PI_STEP_SESSION_DIR = '1';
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

describe('GET /retro/:id/session', () => {
  it('стримит NDJSON pi-сессии ретро с заголовком x-session-source', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const run = createRetroRun(db, {});
    writeSessionFile(join(sessionsRoot, 'retro'), run.id, ENTRIES_BODY);

    const res = await app.inject({
      method: 'GET',
      url: `/issue-resolver/api/v1/retro/${run.id}/session`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['x-session-source']).toBe('live');
    expect(res.body.endsWith(ENTRIES_BODY)).toBe(true);
    const lines = res.body.trim().split('\n').map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ type: 'session', id: run.id });
  });

  it('обработчик стримит: в reply.send уходит async-iterable, а не буфер', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    const run = createRetroRun(db, {});
    writeSessionFile(join(sessionsRoot, 'retro'), run.id, ENTRIES_BODY);

    const app = Fastify({ logger: false });
    openApps.push(app);
    let captured: unknown;
    app.addHook('onSend', async (_request, _reply, payload) => {
      captured = payload;
      return payload;
    });
    await retroSessionRoutes(app, db);
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: `/issue-resolver/api/v1/retro/${run.id}/session`,
    });

    expect(res.statusCode).toBe(200);
    expect(
      typeof (captured as AsyncIterable<unknown>)[Symbol.asyncIterator],
    ).toBe('function');
    expect(Buffer.isBuffer(captured)).toBe(false);
    expect(typeof captured).not.toBe('string');
  });

  it('404, когда прогон не существует', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/issue-resolver/api/v1/retro/missing/session',
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'retro run not found' });
  });

  it('404, когда файла сессии нет', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const run = createRetroRun(db, {});

    const res = await app.inject({
      method: 'GET',
      url: `/issue-resolver/api/v1/retro/${run.id}/session`,
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'session file not found' });
  });
});

describe('GET /issues/:id/manager/chat/session', () => {
  it('стримит NDJSON всей manager-ask сессии задачи', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    writeSessionFile(
      join(sessionsRoot, 'issue-issue-1'),
      'issue.issue-1.manager-ask',
      ENTRIES_BODY,
    );

    const res = await app.inject({
      method: 'GET',
      url: '/issue-resolver/api/v1/issues/issue-1/manager/chat/session',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['x-session-source']).toBe('live');
    expect(res.body.endsWith(ENTRIES_BODY)).toBe(true);
  });

  it('404, когда задача не существует', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/issue-resolver/api/v1/issues/missing/manager/chat/session',
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'issue not found' });
  });

  it('404, когда файла сессии нет', async () => {
    process.env.PI_SESSION_DIR = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);
    seedIssue(db, 'issue-1');

    const res = await app.inject({
      method: 'GET',
      url: '/issue-resolver/api/v1/issues/issue-1/manager/chat/session',
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'session file not found' });
  });
});

describe('GET /issues/:id/devops/run — sessionId из pi-сессии', () => {
  it('отдаёт sessionId devops-сессии, когда файл существует', async () => {
    const sessionsRoot = await makeTempDir();
    process.env.PI_SESSION_DIR = sessionsRoot;
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: await makeTempDir() });
    openApps.push(app);
    seedIssue(db, 'issue-1');
    const run = await createStepRun(db, {
      issueId: 'issue-1',
      iterationId: null,
      step: PipelineStep.devops,
      attempt: 1,
      context: 'manual',
    });
    await updateStepRun(db, run.id, { status: StepRunStatus.success });
    writeSessionFile(
      join(sessionsRoot, 'issue-issue-1'),
      'issue.issue-1.devops',
      ENTRIES_BODY,
    );

    const res = await app.inject({
      method: 'GET',
      url: '/issue-resolver/api/v1/issues/issue-1/devops/run',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().sessionId).toBe('issue.issue-1.devops');
    expect(res.json()).not.toHaveProperty('events');
  });
});
