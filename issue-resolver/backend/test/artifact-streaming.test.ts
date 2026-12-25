import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    createReadStream: vi.fn(actual.createReadStream),
  };
});

const ISSUES_PATH = '/issue-resolver/api/v1/issues';
const ITERATIONS_PATH = '/issue-resolver/api/v1/iterations';

const openApps: Array<{ close: () => Promise<void> }> = [];
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'issue-resolver-streaming-'));
  tempDirs.push(dir);
  return dir;
}

function seedIssue(db: Db, issueId: string): void {
  const now = new Date().toISOString();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Задача со стримингом',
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

function seedCompletedIteration(
  db: Db,
  issueId: string,
  iterationId: string,
): void {
  const now = new Date().toISOString();
  db.insert(iterations)
    .values({
      id: iterationId,
      issue_id: issueId,
      number: 1,
      context: '',
      review_context: '',
      is_review_need: false,
      steps: ['resolve'],
      status: 'completed',
      created_at: now,
      updated_at: now,
    })
    .run();
}

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

beforeEach(() => {
  vi.mocked(createReadStream).mockClear();
});

describe('стриминг артефактов вместо чтения файла в память', () => {
  it('/issues/:id/result: 16 МБ отдаётся потоком, байты и заголовки совпадают', async () => {
    const root = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: root });
    openApps.push(app);
    seedIssue(db, 'big-issue');
    await mkdir(join(root, 'big-issue'), { recursive: true });
    const chunk = Buffer.from('<p>отчёт 🐈</p>\n');
    const body = Buffer.concat(
      Array(Math.ceil((16 * 1024 * 1024) / chunk.length)).fill(chunk),
    );
    const filePath = join(root, 'big-issue', 'report.html');
    await writeFile(filePath, body);
    const fileStat = await stat(filePath);

    const response = await app.inject({
      method: 'GET',
      url: `${ISSUES_PATH}/big-issue/result`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['content-disposition']).toBe('inline');
    expect(response.headers['x-artifact-source']).toBe('root');
    expect(response.headers['x-artifact-mtime']).toBe(
      fileStat.mtime.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    );
    expect(response.headers['content-length']).toBe(String(body.length));
    expect(response.rawPayload.equals(body)).toBe(true);
    expect(createReadStream).toHaveBeenCalledWith(filePath);
  });

  it('/iterations/:id/result: снапшот отдаётся потоком, байты совпадают', async () => {
    const root = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: root });
    openApps.push(app);
    seedIssue(db, 'iter-stream');
    seedCompletedIteration(db, 'iter-stream', 'iter-stream-1');
    const dir = join(root, 'iter-stream', '.iteration-results', 'iter-stream-1');
    await mkdir(dir, { recursive: true });
    const body = '# Отчёт итерации 🐈\n'.repeat(1000);
    const filePath = join(dir, 'report.md');
    await writeFile(filePath, body);

    const response = await app.inject({
      method: 'GET',
      url: `${ITERATIONS_PATH}/iter-stream-1/result`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/markdown');
    expect(response.headers['content-length']).toBe(
      String(Buffer.byteLength(body)),
    );
    expect(response.body).toBe(body);
    expect(createReadStream).toHaveBeenCalledWith(filePath);
  });

  it('/issues/:id/result/files/content: файл отдаётся потоком, байты совпадают', async () => {
    const root = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: root });
    openApps.push(app);
    seedIssue(db, 'file-stream');
    await mkdir(join(root, 'file-stream'), { recursive: true });
    const body = Buffer.from('содержимое файла 🐈\n'.repeat(1000));
    const filePath = join(root, 'file-stream', 'data.bin');
    await writeFile(filePath, body);

    const response = await app.inject({
      method: 'GET',
      url: `${ISSUES_PATH}/file-stream/result/files/content?path=data.bin&inline=1`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe('inline');
    expect(response.headers['content-length']).toBe(String(body.length));
    expect(response.rawPayload.equals(body)).toBe(true);
    expect(createReadStream).toHaveBeenCalledWith(filePath);
  });

  it('404 не меняется: отсутствующий файл и отсутствующий результат', async () => {
    const root = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: root });
    openApps.push(app);
    seedIssue(db, 'empty-issue');
    await mkdir(join(root, 'empty-issue'), { recursive: true });

    const missingFile = await app.inject({
      method: 'GET',
      url: `${ISSUES_PATH}/empty-issue/result/files/content?path=nope.txt`,
    });
    expect(missingFile.statusCode).toBe(404);
    expect(missingFile.json()).toEqual({ error: 'file not found' });

    const missingResult = await app.inject({
      method: 'GET',
      url: `${ISSUES_PATH}/empty-issue/result`,
    });
    expect(missingResult.statusCode).toBe(404);
    expect(missingResult.json()).toEqual({ error: 'result not found' });
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it('ошибка потока после stat не роняет процесс: 500, затем приложение отвечает', async () => {
    const root = await makeTempDir();
    const db = createDb(':memory:');
    const app = buildApp(db, { workspaceRoot: root });
    openApps.push(app);
    seedIssue(db, 'broken-issue');
    await mkdir(join(root, 'broken-issue', 'report.html'), { recursive: true });
    await writeFile(join(root, 'broken-issue', 'ok.txt'), 'живой');

    const broken = await app.inject({
      method: 'GET',
      url: `${ISSUES_PATH}/broken-issue/result`,
    });
    expect(broken.statusCode).toBe(500);

    const alive = await app.inject({
      method: 'GET',
      url: `${ISSUES_PATH}/broken-issue/result/files/content?path=ok.txt&inline=1`,
    });
    expect(alive.statusCode).toBe(200);
    expect(alive.body).toBe('живой');
  });
});