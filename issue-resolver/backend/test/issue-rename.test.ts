import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { TaskStatus } from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issueRepositories, issues, iterations } from '../src/db/schema';
import { FakePiRunner } from '../src/pi/runner';

const ROUTE_PATH = '/issue-resolver/api/v1/issues';
const BACKDATED = '2000-01-01T00:00:00Z';

const CREATION_PAYLOAD = {
  title: 'Задача для переименования',
  repositories: [
    { repository_url: 'https://github.com/acme/app.git', base_branch: 'main' },
  ],
};

function makeEnv(): {
  db: Db;
  app: ReturnType<typeof buildApp>;
  cleanup: () => Promise<void>;
} {
  const db = createDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'issue-resolver-rename-'));
  const pi = new FakePiRunner();
  const app = buildApp(db, { pi, workspaceRoot: root });
  return {
    db,
    app,
    cleanup: async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function createIssue(
  app: ReturnType<typeof buildApp>,
  payload: Record<string, unknown>,
): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: ROUTE_PATH,
    payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json().id;
}

function getIssue(db: Db, issueId: string) {
  return db
    .select()
    .from(issues)
    .where(eq(issues.id, issueId))
    .all()[0];
}

function countIterations(db: Db, issueId: string): number {
  return db
    .select()
    .from(iterations)
    .where(eq(iterations.issue_id, issueId))
    .all().length;
}

function repositoryIds(db: Db, issueId: string): string[] {
  return db
    .select({ id: issueRepositories.id })
    .from(issueRepositories)
    .where(eq(issueRepositories.issue_id, issueId))
    .all()
    .map((row) => row.id);
}

describe('PUT /issues/:id — переименование задачи', () => {
  it('переименовывает не-черновик с итерациями: 200, title обрезан, updated_at обновлён, репозитории не тронуты', async () => {
    const { app, db, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);
    expect(countIterations(db, issueId)).toBe(1);

    const repoIdsBefore = repositoryIds(db, issueId);
    expect(repoIdsBefore).toHaveLength(1);

    db.update(issues)
      .set({ updated_at: BACKDATED })
      .where(eq(issues.id, issueId))
      .run();

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: '  Новое имя задачи  ' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().title).toBe('Новое имя задачи');

    const after = getIssue(db, issueId);
    expect(after.title).toBe('Новое имя задачи');
    expect(after.updated_at > BACKDATED).toBe(true);
    expect(repositoryIds(db, issueId)).toStrictEqual(repoIdsBefore);
    expect(countIterations(db, issueId)).toBe(1);

    await cleanup();
  });

  it('пробельный title у не-черновика → 400', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: '   ' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('title: title обязателен');

    await cleanup();
  });

  it('пустой title у не-черновика → 400', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: '' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('title: title обязателен');

    await cleanup();
  });

  it('title из 201 символа у не-черновика → 400', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: 'я'.repeat(201) },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('title: title не длиннее 200 символов');

    await cleanup();
  });

  it('title ровно из 200 символов у не-черновика → 200', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);
    const title = 'я'.repeat(200);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().title).toBe(title);

    await cleanup();
  });

  it('не-черновик: title + description → 409', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: 'Новое имя', description: 'Описание' },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('only draft issues can be edited');

    await cleanup();
  });

  it('не-черновик: repositories → 409', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          {
            repository_url: 'https://github.com/acme/app.git',
            base_branch: 'dev',
          },
        ],
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('only draft issues can be edited');

    await cleanup();
  });

  it('черновик: PUT с title по-прежнему работает и обрезает пробелы', async () => {
    const { app, db, cleanup } = makeEnv();
    const issueId = await createIssue(app, {
      ...CREATION_PAYLOAD,
      run_immediately: false,
    });
    expect(getIssue(db, issueId).status).toBe('draft');

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: '  Обрезанное имя  ' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().title).toBe('Обрезанное имя');
    expect(getIssue(db, issueId).title).toBe('Обрезанное имя');

    await cleanup();
  });

  it('не-черновик: title + лишний ключ → 409', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: 'Новое имя', anything: 1 },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('only draft issues can be edited');

    await cleanup();
  });

  it('не-черновик: лишний ключ с невалидным title → 400, а не 409', async () => {
    const { app, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: '   ', anything: 1 },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('title: title обязателен');

    await cleanup();
  });

  it('только title переименовывает задачу в любом статусе', async () => {
    const { app, db, cleanup } = makeEnv();
    const issueId = await createIssue(app, CREATION_PAYLOAD);
    db.update(issues)
      .set({ status: TaskStatus.failed })
      .where(eq(issues.id, issueId))
      .run();

    const response = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { title: 'Имя после падения' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().title).toBe('Имя после падения');
    expect(getIssue(db, issueId).title).toBe('Имя после падения');

    await cleanup();
  });
});

describe('POST /issues — валидация title', () => {
  it('title длиннее 200 символов → 400', async () => {
    const { app, cleanup } = makeEnv();

    const response = await app.inject({
      method: 'POST',
      url: ROUTE_PATH,
      payload: {
        ...CREATION_PAYLOAD,
        title: 'я'.repeat(201),
        run_immediately: false,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('title: title не длиннее 200 символов');

    await cleanup();
  });

  it('пробельный title без jira_issue_url → 400', async () => {
    const { app, cleanup } = makeEnv();

    const response = await app.inject({
      method: 'POST',
      url: ROUTE_PATH,
      payload: { title: '   ', run_immediately: false },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.split('; ')).toContain('title: title обязателен');

    await cleanup();
  });
});