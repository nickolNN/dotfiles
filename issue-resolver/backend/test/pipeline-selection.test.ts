import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { RunInstructionsStatus, TaskStatus } from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import { MULTIPLE_DEV_SERVERS_MESSAGE } from '../src/validation';
import { createDb } from '../src/db/client';
import { issueRepositories, issues } from '../src/db/schema';

const ROUTE_PATH = '/issue-resolver/api/v1/issues';

const openApps: Array<{ close: () => Promise<void> }> = [];

function makeApp(): ReturnType<typeof buildApp> {
  const app = buildApp(createDb(':memory:'));
  openApps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

async function createIssue(
  app: ReturnType<typeof buildApp>,
  payload: Record<string, unknown>,
) {
  return app.inject({ method: 'POST', url: ROUTE_PATH, payload });
}

describe('выбор шагов: задача (POST /issues)', () => {
  it('без галочек (pipeline_steps: []) → 400, задача не создаётся', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Без шагов',
      pipeline_steps: [],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('хотя бы один шаг');

    const list = await app.inject({ method: 'GET', url: ROUTE_PATH });
    expect(list.json().items ?? list.json()).toEqual([]);
  });

  it('одна галочка: только MR без resolve → шаги остаются [pr]', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Только MR',
      pipeline_steps: ['pr'],
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().pipeline_steps).toEqual(['pr']);
  });

  it('две галочки: review + pr → порядок сохраняется, resolve не дописан', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Ревью и MR',
      pipeline_steps: ['review', 'pr'],
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().pipeline_steps).toEqual(['review', 'pr']);
  });

  it('без pr в галочках → pr не дописывается даже с create_mr у репозитория', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Ревью без MR',
      pipeline_steps: ['resolve', 'review'],
      repositories: [
        {
          repository_url: 'https://github.com/acme/app.git',
          base_branch: 'main',
          create_mr: false,
        },
      ],
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().pipeline_steps).toEqual(['resolve', 'review']);
  });

  it('четыре галочки + create_mr репозитория → pr дописан в конец', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Полный набор',
      pipeline_steps: ['refine', 'resolve', 'review', 'test'],
      repositories: [
        {
          repository_url: 'https://github.com/acme/app.git',
          base_branch: 'main',
          create_mr: true,
        },
      ],
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().pipeline_steps).toEqual([
      'refine',
      'resolve',
      'review',
      'test',
      'pr',
    ]);
  });

  it('дубликаты схлопываются, порядок остаётся пользовательским', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Дубли',
      pipeline_steps: ['review', 'resolve', 'review', 'pr'],
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().pipeline_steps).toEqual(['review', 'resolve', 'pr']);
  });

  it('PUT черновика с пустым pipeline_steps → 400 (снять все галочки нельзя)', async () => {
    const app = makeApp();
    const created = await createIssue(app, {
      title: 'Задача',
      pipeline_steps: ['resolve'],
      run_immediately: false,
    });
    const issueId = created.json().id;

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { pipeline_steps: [] },
    });

    expect(put.statusCode).toBe(400);
    expect(put.json().error).toContain('хотя бы один шаг');
  });

  it('PUT черновика: снятая галочка resolve остаётся снятой', async () => {
    const app = makeApp();
    const created = await createIssue(app, {
      title: 'Задача',
      pipeline_steps: ['resolve', 'pr'],
      run_immediately: false,
    });
    const issueId = created.json().id;

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { pipeline_steps: ['pr'] },
    });

    expect(put.statusCode).toBe(200);
    expect(put.json().pipeline_steps).toEqual(['pr']);
  });
});

describe('legacy PUT /issues/:id — кэш инструкций при пересоздании строк', () => {
  const CLONE_URL = 'https://git.example.com/acme/app.git';
  const NOW = '2026-06-01T00:00:00.000Z';

  async function draftWithInstructions(): Promise<{
    db: ReturnType<typeof createDb>;
    app: ReturnType<typeof buildApp>;
    issueId: string;
    rowId: string;
  }> {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);

    const created = await app.inject({
      method: 'POST',
      url: ROUTE_PATH,
      payload: {
        title: 'Черновик',
        pipeline_steps: ['resolve'],
        run_immediately: false,
        repositories: [
          { repository_url: CLONE_URL, base_branch: 'main', create_mr: false },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const issueId = created.json().id as string;
    const stored = db
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, issueId))
      .get();
    if (!stored) throw new Error('строка репозитория не создана');

    db.update(issueRepositories)
      .set({
        run_instructions: '# Run\nnpm ci',
        run_instructions_status: RunInstructionsStatus.generated,
        updated_at: NOW,
      })
      .where(eq(issueRepositories.id, stored.id))
      .run();

    return { db, app, issueId, rowId: stored.id };
  }

  const putRepositories = (
    app: ReturnType<typeof buildApp>,
    issueId: string,
    repositories: Array<Record<string, unknown>>,
  ) =>
    app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: { repositories },
    });

  it('та же пара (url, branch) сохраняет инструкции и статус', async () => {
    const { db, app, issueId, rowId } = await draftWithInstructions();

    const put = await putRepositories(app, issueId, [
      { repository_url: CLONE_URL, base_branch: 'main', create_mr: false },
    ]);

    expect(put.statusCode).toBe(200);
    const rows = db
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, issueId))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(rowId);
    expect(rows[0].run_instructions).toBe('# Run\nnpm ci');
    expect(rows[0].run_instructions_status).toBe(RunInstructionsStatus.generated);
  });

  it('другая ветка той же ссылки кэш не получает', async () => {
    const { db, app, issueId } = await draftWithInstructions();

    const put = await putRepositories(app, issueId, [
      { repository_url: CLONE_URL, base_branch: 'dev', create_mr: false },
    ]);

    expect(put.statusCode).toBe(200);
    const row = db
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, issueId))
      .get();
    expect(row?.run_instructions).toBeNull();
    expect(row?.run_instructions_status).toBe(RunInstructionsStatus.unknown);
  });

  it('browse-форма той же ссылки считается той же парой', async () => {
    const { db, app, issueId } = await draftWithInstructions();

    const put = await putRepositories(app, issueId, [
      {
        repository_url: 'https://git.example.com/acme/app',
        base_branch: 'main',
        create_mr: false,
      },
    ]);

    expect(put.statusCode).toBe(200);
    const row = db
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, issueId))
      .get();
    expect(row?.repository_url).toBe('https://git.example.com/acme/app');
    expect(row?.run_instructions).toBe('# Run\nnpm ci');
  });

  it('другая задача сохранила бы кэш: совпадение ищет по строкам этой задачи', async () => {
    const { db, app, issueId } = await draftWithInstructions();
    const other = await app.inject({
      method: 'POST',
      url: ROUTE_PATH,
      payload: {
        title: 'Другая',
        pipeline_steps: ['resolve'],
        run_immediately: false,
        repositories: [
          { repository_url: CLONE_URL, base_branch: 'main', create_mr: false },
        ],
      },
    });
    expect(other.statusCode).toBe(201);

    const put = await putRepositories(app, issueId, [
      { repository_url: CLONE_URL, base_branch: 'main', create_mr: false },
    ]);

    expect(put.statusCode).toBe(200);
    const otherRow = db
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, other.json().id as string))
      .get();
    expect(otherRow?.run_instructions).toBeNull();
  });
});

describe('POST /issues — точка входа dev-сервера одна', () => {
  const FIRST = 'https://git.example.com/acme/first.git';
  const SECOND = 'https://git.example.com/acme/second.git';

  it('две отметки → 400 с текстом владельца, задача не создана', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Две точки входа',
      repositories: [
        { repository_url: FIRST, base_branch: 'main', dev_server: true },
        { repository_url: SECOND, base_branch: 'main', dev_server: true },
      ],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(`repositories: ${MULTIPLE_DEV_SERVERS_MESSAGE}`);

    const list = await app.inject({ method: 'GET', url: ROUTE_PATH });
    expect(list.json().items ?? list.json()).toEqual([]);
  });

  it('одна отметка и один false — правило молчит', async () => {
    const app = makeApp();

    const res = await createIssue(app, {
      title: 'Одна точка входа',
      pipeline_steps: [],
      repositories: [
        { repository_url: FIRST, base_branch: 'main', dev_server: true },
        { repository_url: SECOND, base_branch: 'main', dev_server: false },
      ],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).not.toContain(MULTIPLE_DEV_SERVERS_MESSAGE);
    expect(res.json().error).toContain('хотя бы один шаг');
  });
});

describe('legacy PUT /issues/:id — точка входа dev-сервера', () => {
  const NOW = '2026-06-01T00:00:00.000Z';
  const ENTRY_URL = 'https://git.example.com/acme/entry.git';
  const FRESH_URL = 'https://git.example.com/acme/fresh.git';
  const SECOND_URL = 'https://git.example.com/acme/second.git';

  function seedDraft(
    db: ReturnType<typeof createDb>,
    rows: Array<{ url: string; devServer: boolean; bootstrap?: boolean }>,
  ): string {
    const issueId = randomUUID();
    db.insert(issues)
      .values({
        id: issueId,
        title: 'Черновик',
        jira_issue_url: null,
        pipeline_steps: ['resolve'],
        container_name: null,
        status: TaskStatus.draft,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    for (const row of rows) {
      db.insert(issueRepositories)
        .values({
          id: randomUUID(),
          issue_id: issueId,
          repository_url: row.url,
          branch_name: 'main',
          create_mr: false,
          bootstrap_enabled: row.bootstrap ?? true,
          dev_server: row.devServer,
          created_at: NOW,
          updated_at: NOW,
        })
        .run();
    }
    return issueId;
  }

  function entryFlags(db: ReturnType<typeof createDb>, issueId: string) {
    return db
      .select({
        repository_url: issueRepositories.repository_url,
        dev_server: issueRepositories.dev_server,
      })
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, issueId))
      .all()
      .map((row) => `${row.repository_url.split('/').pop()}=${row.dev_server}`)
      .sort();
  }

  it('без dev_server в payload сохранённая точка входа остаётся, bootstrap-строка не продвигается', async () => {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const issueId = seedDraft(db, [
      { url: ENTRY_URL, devServer: true },
      { url: SECOND_URL, devServer: false },
    ]);

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          { repository_url: FRESH_URL, base_branch: 'main', create_mr: false },
          { repository_url: ENTRY_URL, base_branch: 'main', create_mr: false },
        ],
      },
    });

    expect(put.statusCode).toBe(200);
    expect(entryFlags(db, issueId)).toEqual([
      `${ENTRY_URL.split('/').pop()}=true`,
      `${FRESH_URL.split('/').pop()}=false`,
    ]);
  });

  it('удаление строки точки входа оставляет ноль точек входа', async () => {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const issueId = seedDraft(db, [
      { url: ENTRY_URL, devServer: true },
      { url: SECOND_URL, devServer: false },
    ]);

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          { repository_url: SECOND_URL, base_branch: 'main', create_mr: false },
        ],
      },
    });

    expect(put.statusCode).toBe(200);
    expect(entryFlags(db, issueId)).toEqual([
      `${SECOND_URL.split('/').pop()}=false`,
    ]);
  });

  it('явный dev_server: false снятую точку входа не возвращает', async () => {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const issueId = seedDraft(db, [{ url: ENTRY_URL, devServer: true }]);

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          {
            repository_url: ENTRY_URL,
            base_branch: 'main',
            create_mr: false,
            dev_server: false,
          },
        ],
      },
    });

    expect(put.statusCode).toBe(200);
    expect(entryFlags(db, issueId)).toEqual([
      `${ENTRY_URL.split('/').pop()}=false`,
    ]);
  });

  it('перенос точки входа явным флагом снимает со старой строки', async () => {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const issueId = seedDraft(db, [
      { url: ENTRY_URL, devServer: true },
      { url: SECOND_URL, devServer: false },
    ]);

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          {
            repository_url: SECOND_URL,
            base_branch: 'main',
            create_mr: false,
            dev_server: true,
          },
          { repository_url: ENTRY_URL, base_branch: 'main', create_mr: false },
        ],
      },
    });

    expect(put.statusCode).toBe(200);
    expect(entryFlags(db, issueId)).toEqual([
      `${ENTRY_URL.split('/').pop()}=false`,
      `${SECOND_URL.split('/').pop()}=true`,
    ]);
  });

  it('две dev_server: true в payload → 409 multiple_dev_servers, строки не тронуты', async () => {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const issueId = seedDraft(db, [
      { url: ENTRY_URL, devServer: true },
      { url: SECOND_URL, devServer: false },
    ]);

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          {
            repository_url: ENTRY_URL,
            base_branch: 'main',
            create_mr: false,
            dev_server: true,
          },
          {
            repository_url: SECOND_URL,
            base_branch: 'main',
            create_mr: false,
            dev_server: true,
          },
        ],
      },
    });

    const conflictBody = put.json() as { code?: string; error?: string };
    expect(
      [put.statusCode, conflictBody.code, conflictBody.error],
      `body: ${put.body}`,
    ).toEqual([409, 'multiple_dev_servers', MULTIPLE_DEV_SERVERS_MESSAGE]);
    expect(entryFlags(db, issueId)).toEqual([
      `${ENTRY_URL.split('/').pop()}=true`,
      `${SECOND_URL.split('/').pop()}=false`,
    ]);
  });

  it('дефолт bootstrap с dev_server требует включённого bootstrap', async () => {
    const db = createDb(':memory:');
    const app = buildApp(db);
    openApps.push(app);
    const issueId = seedDraft(db, [{ url: ENTRY_URL, devServer: false }]);

    const put = await app.inject({
      method: 'PUT',
      url: `${ROUTE_PATH}/${issueId}`,
      payload: {
        repositories: [
          {
            repository_url: ENTRY_URL,
            base_branch: 'main',
            create_mr: false,
            bootstrap_enabled: false,
            dev_server: true,
          },
        ],
      },
    });

    expect(put.statusCode).toBe(400);
    expect(put.json().error).toContain('bootstrap');
    expect(entryFlags(db, issueId)).toEqual([
      `${ENTRY_URL.split('/').pop()}=false`,
    ]);
  });
});
