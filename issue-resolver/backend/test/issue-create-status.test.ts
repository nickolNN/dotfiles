import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { TaskStatus } from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import { issueRepositories, iterations } from '../src/db/schema';

const ENDPOINT = '/issue-resolver/api/v1/issues';
const APP_URL = 'https://github.com/acme/app.git';
const LIB_URL = 'https://github.com/acme/lib.git';
const TURN_CAP = 300;
const WAIT_CAP = 200;

const roots: string[] = [];
const spies: Array<ReturnType<typeof vi.spyOn>> = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-create-status-'));
  roots.push(root);
  return root;
}

function blockedRoot(): string {
  const root = tempRoot();
  const blocker = join(root, 'not-a-directory');
  writeFileSync(blocker, '');
  return join(blocker, 'workspaces');
}

interface Transition {
  rightAfterResponse: string | null;
  immediateTurns: number | null;
  waitedMs: number | null;
  finalStatus: string | null;
  workspaceDirCreated: boolean;
  loggedErrors: string[];
}

async function observe(workspaceRoot: string): Promise<Transition> {
  const db = createDb(':memory:');
  const loggedErrors: string[] = [];
  const errorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation((...args: unknown[]) => {
      loggedErrors.push(args.map((arg) => String(arg)).join(' '));
    });
  spies.push(errorSpy);

  const instance = buildApp(db, { workspaceRoot });
  const response = await instance.inject({
    method: 'POST',
    url: ENDPOINT,
    payload: {
      title: 'Когда итерация покидает pending',
      repositories: [{ repository_url: APP_URL, base_branch: 'main' }],
    },
  });
  expect(response.statusCode).toBe(201);
  const created = response.json() as { id: string };
  const iterationId = String(
    db
      .select({ id: iterations.id })
      .from(iterations)
      .where(eq(iterations.issue_id, created.id))
      .get()?.id,
  );

  const read = (): string | null =>
    db
      .select({ status: iterations.status })
      .from(iterations)
      .where(eq(iterations.id, iterationId))
      .get()?.status ?? null;

  const rightAfterResponse = read();
  let immediateTurns = 0;
  while (immediateTurns < TURN_CAP && read() === TaskStatus.pending) {
    await new Promise((resolve) => setImmediate(resolve));
    immediateTurns += 1;
  }

  let waitedMs = 0;
  while (waitedMs < WAIT_CAP && read() === TaskStatus.pending) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    waitedMs += 5;
  }

  const finalStatus = read();
  const settled =
    finalStatus !== null && finalStatus !== TaskStatus.pending;
  await instance.close();

  return {
    rightAfterResponse,
    immediateTurns: settled ? immediateTurns : null,
    waitedMs: settled && immediateTurns === TURN_CAP ? waitedMs : null,
    finalStatus,
    workspaceDirCreated: existsSync(join(workspaceRoot, created.id)),
    loggedErrors,
  };
}

function report(label: string, diagnosis: Transition): void {
  console.log(
    `DIAG ${label} ${JSON.stringify({
      rightAfterResponse: diagnosis.rightAfterResponse,
      immediateTurns: diagnosis.immediateTurns,
      waitedMs: diagnosis.waitedMs,
      finalStatus: diagnosis.finalStatus,
      workspaceDirCreated: diagnosis.workspaceDirCreated,
      errorCount: diagnosis.loggedErrors.length,
      errors: diagnosis.loggedErrors.map((line) => line.slice(0, 160)),
    })}`,
  );
}

describe('POST /issues — контракт create и момент перехода статуса', () => {
  it('первая bootstrap-репа получает dev_server, вторая нет', async () => {
    const db = createDb(':memory:');
    const response = await buildApp(db, {
      workspaceRoot: tempRoot(),
    }).inject({
      method: 'POST',
      url: ENDPOINT,
      payload: {
        title: 'Контракт create',
        repositories: [
          { repository_url: APP_URL, base_branch: 'main' },
          { repository_url: LIB_URL, base_branch: 'main' },
        ],
      },
    });

    expect(response.statusCode).toBe(201);
    const created = response.json() as { id: string };
    const rows = db
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issue_id, created.id))
      .all();

    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.repository_url === APP_URL)?.dev_server,
    ).toBe(true);
    expect(
      rows.find((row) => row.repository_url === LIB_URL)?.dev_server,
    ).toBe(false);
    expect(rows.every((row) => row.bootstrap_enabled === true)).toBe(true);
  });

  it('доступная рабочая папка: итерация уже не pending в момент ответа', async () => {
    const diagnosis = await observe(tempRoot());
    report('writable', diagnosis);

    expect(diagnosis.finalStatus).not.toBe(TaskStatus.pending);
    expect(diagnosis.rightAfterResponse).not.toBe(TaskStatus.pending);
    expect(diagnosis.workspaceDirCreated).toBe(true);
  });

  it('недоступная рабочая папка: падение обхода dev-сервера не оставляет pending', async () => {
    const diagnosis = await observe(blockedRoot());
    report('blocked', diagnosis);

    expect(diagnosis.rightAfterResponse).not.toBe(TaskStatus.pending);
    expect(diagnosis.finalStatus).not.toBe(TaskStatus.pending);
    if (diagnosis.workspaceDirCreated === false) {
      expect(diagnosis.loggedErrors.join('\n')).toMatch(
        /failed to exclude infra files|dev server|EACCES|ENOENT|ENOTDIR/,
      );
    }
  });
});
