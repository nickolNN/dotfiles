import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PipelineStep } from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import { createDb, type Db } from '../src/db/client';
import { iterations, issues } from '../src/db/schema';

const ITERATIONS_PATH = '/issue-resolver/api/v1/iterations';
const NOW = '2026-12-25T00:00:00Z';

const openApps: Array<{ close: () => Promise<void> }> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedIteration(db: Db): string {
  const iterationId = randomUUID();
  db.insert(issues)
    .values({
      id: 'issue-1',
      title: 'Задача с агентскими сессиями',
      pipeline_steps: [PipelineStep.resolve],
      status: 'running',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(iterations)
    .values({
      id: iterationId,
      issue_id: 'issue-1',
      number: 1,
      steps: [PipelineStep.resolve],
      status: 'running',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return iterationId;
}

function sessionDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-agent-session-'));
  tempDirs.push(root);
  vi.stubEnv('PI_SESSION_DIR', root);
  const dir = join(root, 'issue-issue-1');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeSession(dir: string, id: string): void {
  const header = JSON.stringify({
    type: 'session',
    version: 3,
    id,
    timestamp: NOW,
    cwd: '/workspaces/issue-1',
  });
  writeFileSync(
    join(dir, `2026-12-25T00-00-00-000Z_${id}.jsonl`),
    `${header}\n{"type":"custom","id":"c1"}\n`,
  );
}

describe('GET /iterations/:id/agents/:agentId/session', () => {
  it('отдаёт NDJSON сессии воркера по его agentId', async () => {
    const db = createDb(':memory:');
    const iterationId = seedIteration(db);
    const dir = sessionDir();
    writeSession(dir, 'run.abc.s1.w0');
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${iterationId}/agents/run.abc.s1.w0/session`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"id":"c1"');
  });

  it('координатор: agentId без префикса run. находится через stepRunId', async () => {
    const db = createDb(':memory:');
    const iterationId = seedIteration(db);
    const dir = sessionDir();
    writeSession(dir, 'run.abc');
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${iterationId}/agents/abc/session`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"id":"c1"');
  });

  it('404 для агента без файла сессии', async () => {
    const db = createDb(':memory:');
    const iterationId = seedIteration(db);
    sessionDir();
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/${iterationId}/agents/run.missing.s1.w0/session`,
    });

    expect(response.statusCode).toBe(404);
  });

  it('404 для несуществующей итерации', async () => {
    const db = createDb(':memory:');
    seedIteration(db);
    const app = buildApp(db);
    openApps.push(app);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/no-such-iteration/agents/run.abc.s1.w0/session`,
    });

    expect(response.statusCode).toBe(404);
  });
});
