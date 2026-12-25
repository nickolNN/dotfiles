import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PiLiveEvent, SSEEvent } from '@issue-resolver/shared';
import {
  PipelineStep,
  SessionAddress,
  StepRunStatus,
  SyntheticDevopsContext,
} from '@issue-resolver/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import {
  issueRepositories,
  issues,
  repositories,
  stepRuns,
} from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import {
  claimWorkspacePrepare,
  isWorkspacePreparing,
} from '../src/workflow/prepare-claim';
import { FakePiRunner } from '../src/pi/runner';
import { SESSION_STALE_MS } from '../src/pi/session-liveness';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import type { SseHub } from '../src/sse/hub';
import type { DevOpsAgent, DevOpsResult } from '../src/workflow/devops';
import type { DevOpsFactory } from '../src/workflow/engine';
import { buildApp } from '../src/app';

const ENDPOINT = '/issue-resolver/api/v1/issues';
const REPO_URL = 'https://example.com/acme/app.git';
const NOW = '2026-06-01T00:00:00.000Z';

const openApps: Array<{ close: () => Promise<void> }> = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-devops-routes-'));
  roots.push(root);
  return root;
}

function seedIssue(db: Db, repoName = 'app'): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'DevOps routes',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(repositories)
    .values({
      id: randomUUID(),
      url: REPO_URL,
      full_name: `acme/${repoName}`,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(issueRepositories)
    .values({
      id: randomUUID(),
      issue_id: issueId,
      repository_url: REPO_URL,
      branch_name: 'main',
      create_mr: false,
      bootstrap_enabled: true,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return issueId;
}

function makeClone(root: string, issueId: string, repoName = 'app'): void {
  mkdirSync(join(root, issueId, repoName, '.git'), { recursive: true });
}

class RecordingSseHub implements SseHub {
  readonly events: SSEEvent[] = [];

  publish(event: SSEEvent): void {
    this.events.push(event);
  }

  subscribe(): () => void {
    return () => {};
  }

  subscribeByIssue(): () => void {
    return () => {};
  }

  subscribeGlobal(): () => void {
    return () => {};
  }
}

function factoryReturning(
  result: DevOpsResult,
  events: PiLiveEvent[] = [],
): DevOpsFactory {
  return (params) => {
    const agent: DevOpsAgent = {
      async runDevOps() {
        params.onStdout?.('devops stdout');
        for (const event of events) params.onEvent?.(event);
        return result;
      },
    };
    return agent;
  };
}

function makeApp(
  db: Db,
  overrides: { devopsFactory?: DevOpsFactory; sse?: SseHub; workspaceRoot: string },
) {
  const app = buildApp(db, {
    container: new FakeContainerController(),
    git: new FakeGitService(),
    pi: new FakePiRunner(),
    mr: new FakeMrClient(),
    control: new InMemoryStepSessionRegistry(),
    local: true,
    ...overrides,
  });
  openApps.push(app);
  return app;
}

async function waitFor(
  probe: () => Promise<boolean> | boolean,
  attempts = 50,
): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('условие не наступило за отведённое время');
}

describe('POST /issues/:id/devops', () => {
  it('202: прогон стартует и доходит до success', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const app = makeApp(db, {
      workspaceRoot: root,
      devopsFactory: factoryReturning({
        success: true,
        instructions: '# Run',
        stats: null,
      }),
    });

    const response = await app.inject({
      method: 'POST',
      url: `${ENDPOINT}/${issueId}/devops`,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ ok: true });

    const status = await waitForStatus(app, issueId, 'success');
    expect(status.status).toBe('success');
    expect(status.runId).toBeTruthy();
  });

  it('409: ручный прогон, пока готовится рабочая папка', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const app = makeApp(db, {
      workspaceRoot: root,
      devopsFactory: factoryReturning({ success: true, instructions: 'x' }),
    });
    const releasePrepare = claimWorkspacePrepare(issueId);
    expect(isWorkspacePreparing(issueId)).toBe(true);

    try {
      const response = await app.inject({
        method: 'POST',
        url: `${ENDPOINT}/${issueId}/devops`,
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain('preparation');
    } finally {
      releasePrepare();
    }
    expect(isWorkspacePreparing(issueId)).toBe(false);
  });

  it('после освобождения claim тот же POST даёт 202', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const app = makeApp(db, {
      workspaceRoot: root,
      devopsFactory: factoryReturning({ success: true, instructions: 'x' }),
    });
    claimWorkspacePrepare(issueId)();

    const response = await app.inject({
      method: 'POST',
      url: `${ENDPOINT}/${issueId}/devops`,
    });
    expect(response.statusCode).toBe(202);

    await waitForStatus(app, issueId, 'success');
  });

  it('404: чужая задача', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const app = makeApp(db, {
      workspaceRoot: root,
      devopsFactory: factoryReturning({ success: true, instructions: 'x' }),
    });

    const response = await app.inject({
      method: 'POST',
      url: `${ENDPOINT}/${randomUUID()}/devops`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('400: devops-агент не настроен', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });

    const response = await app.inject({
      method: 'POST',
      url: `${ENDPOINT}/${issueId}/devops`,
    });
    expect(response.statusCode).toBe(400);
  });

  it('очистка устаревшего прогона снимает и блокировку подготовки', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const app = makeApp(db, {
      workspaceRoot: root,
      devopsFactory: factoryReturning({ success: true, instructions: 'x' }),
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T12:00:00.000Z'));
    const staleSeedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const releasePrepare = claimWorkspacePrepare(issueId);
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.running,
      context: 'manual',
      at: staleSeedAt,
    });
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      const blocked = await app.inject({
        method: 'POST',
        url: `${ENDPOINT}/${issueId}/devops`,
      });
      expect(blocked.statusCode).toBe(409);

      vi.setSystemTime(Date.now() + SESSION_STALE_MS + 1_000);
      const status = await app.inject({
        method: 'GET',
        url: `${ENDPOINT}/${issueId}/devops/status`,
      });
      expect((status.json() as StatusPayload).status).toBe('failed');
      expect(isWorkspacePreparing(issueId)).toBe(false);

      const accepted = await app.inject({
        method: 'POST',
        url: `${ENDPOINT}/${issueId}/devops`,
      });
      expect(accepted.statusCode).toBe(202);
      await waitForStatus(app, issueId, 'success');
    } finally {
      releasePrepare();
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('409: второй прогон, пока первый активен', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factory: DevOpsFactory = () => ({
      async runDevOps() {
        await gate;
        return { success: true, instructions: 'x', stats: null };
      },
    });
    const app = makeApp(db, { workspaceRoot: root, devopsFactory: factory });

    const first = await app.inject({
      method: 'POST',
      url: `${ENDPOINT}/${issueId}/devops`,
    });
    expect(first.statusCode).toBe(202);
    await waitFor(async () => {
      const running = await app.inject({
        method: 'GET',
        url: `${ENDPOINT}/${issueId}/devops/status`,
      });
      return running.json().status === 'running';
    });

    const second = await app.inject({
      method: 'POST',
      url: `${ENDPOINT}/${issueId}/devops`,
    });
    expect(second.statusCode).toBe(409);

    release();
    await waitForStatus(app, issueId, 'success');
  });

  it('failed: прогон с ошибкой отражается в статусе и feedback', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const app = makeApp(db, {
      workspaceRoot: root,
      devopsFactory: factoryReturning({
        success: false,
        instructions: null,
        error: 'сборка не найдена',
        stats: null,
      }),
    });

    await app.inject({ method: 'POST', url: `${ENDPOINT}/${issueId}/devops` });
    const status = await waitForStatus(app, issueId, 'failed');
    expect(status.status).toBe('failed');
    expect(status.feedback).toContain('сборка не найдена');
  });
});

describe('GET /issues/:id/devops/status', () => {
  it('idle: прогонов не было', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'idle' });
  });

  it('404: чужая задача', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const app = makeApp(db, { workspaceRoot: root });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${randomUUID()}/devops/status`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('синтетический маркер правки репозиториев не становится прогоном DevOps', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    const realRunId = seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.success,
      context: 'post-prepare',
      at: '2026-06-01T10:00:00.000Z',
    });
    seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'git clone --bare … timed out after 300000ms',
      at: '2026-06-01T11:00:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    const payload = response.json() as StatusPayload & { runId?: string };
    expect(payload.runId).toBe(realRunId);
    expect(payload.status).toBe('success');
    expect(payload.feedback ?? '').not.toContain('timed out');
  });

  it('маркер отказа dev-сервера тоже не затемняет статус', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    const realRunId = seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.success,
      context: 'manual',
      at: '2026-06-01T10:00:00.000Z',
    });
    seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.dev_server_restart,
      feedback: 'Нет свободных dev-портов',
      at: '2026-06-01T11:00:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/run`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe(realRunId);
  });

  it('skipped-маркер тоже выходит в notice, status остаётся idle', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.skipped,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'идёт подготовка рабочей папки',
      at: '2026-06-01T11:00:00.000Z',
      updatedAt: '2026-06-01T11:05:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    const payload = response.json() as StatusPayload;

    expect(Object.keys(payload).sort()).toEqual(['notice', 'status']);
    expect(payload.status).toBe('idle');
    expect(payload.notice).toEqual({
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'идёт подготовка рабочей папки',
      at: '2026-06-01T11:05:00.000Z',
      status: StepRunStatus.skipped,
    });
  });

  it('маркер — единственная строка: status остаётся idle, notice отдаёт причину', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.dev_server_restart,
      feedback: 'Нет свободных dev-портов в окне процесса 5175–5199',
      at: '2026-06-01T11:00:00.000Z',
      updatedAt: '2026-06-01T11:05:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as StatusPayload;
    expect(Object.keys(payload).sort()).toEqual(['notice', 'status']);
    expect(payload.status).toBe('idle');
    expect(payload.notice).toEqual({
      context: SyntheticDevopsContext.dev_server_restart,
      feedback: 'Нет свободных dev-портов в окне процесса 5175–5199',
      at: '2026-06-01T11:05:00.000Z',
      status: StepRunStatus.failed,
    });
  });

  it('без синтетической строки ответ не получает нового ключа', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: 'manual',
      feedback: 'app: нет package.json',
      at: '2026-06-01T10:00:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    const payload = response.json() as StatusPayload;
    expect(Object.keys(payload).sort()).toEqual([
      'feedback',
      'finishedAt',
      'runId',
      'runStatus',
      'startedAt',
      'status',
      'updatedAt',
    ]);
    expect(payload).not.toHaveProperty('notice');
  });

  it('маркер не становится прогоном: /devops/run остаётся 404', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'git clone --bare … timed out',
      at: '2026-06-01T11:00:00.000Z',
    });

    const run = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/run`,
    });
    expect(run.statusCode).toBe(404);

    const status = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect(status.json() as StatusPayload).toMatchObject({ status: 'idle' });
  });

  it('новейший успешный repos-edited маркер подавляет старую ошибку перезапуска: последнее автоматическое действие задачи завершилось чисто, поэтому прошлая ошибка остаётся историей таймлайна', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'git clone --bare … timed out',
      at: '2026-06-01T10:00:00.000Z',
    });
    seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.success,
      context: SyntheticDevopsContext.repos_edited,
      at: '2026-06-01T11:00:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect(response.json() as StatusPayload).not.toHaveProperty('notice');
  });

  it('маркер не в статусе failed остаётся без предупреждения', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.running,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'остался текст от прошлой попытки',
      at: '2026-06-01T11:00:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect(response.json() as StatusPayload).toEqual({ status: 'idle' });
  });

  it('из двух маркеров берётся последний по created_at (при равенстве по rowid), а не по updated_at: updated_at только отдаётся в notice как at, но не упорядочивает', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'старая ошибка, записанная позже всех',
      at: '2026-06-01T10:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
    });
    seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.skipped,
      context: SyntheticDevopsContext.dev_server_restart,
      feedback: 'свежая ошибка',
      at: '2026-06-01T11:00:00.000Z',
      updatedAt: '2026-06-01T11:30:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect((response.json() as StatusPayload).notice).toEqual({
      context: SyntheticDevopsContext.dev_server_restart,
      feedback: 'свежая ошибка',
      at: '2026-06-01T11:30:00.000Z',
      status: StepRunStatus.skipped,
    });
  });

  it('синтетический контекст на другом шаге игнорируется', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'строка шага resolve, не devops',
      at: '2026-06-01T10:00:00.000Z',
      step: PipelineStep.resolve,
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    expect(response.json() as StatusPayload).toEqual({ status: 'idle' });
  });

  it('notice идёт рядом с реальным прогоном, не меняя его статуса', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    const realRunId = seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: 'manual',
      feedback: 'app: нет package.json',
      at: '2026-06-01T10:00:00.000Z',
    });
    seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'git clone --bare … timed out',
      at: '2026-06-01T11:00:00.000Z',
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    const payload = response.json() as StatusPayload;
    expect(payload.status).toBe('failed');
    expect(payload.runId).toBe(realRunId);
    expect(payload.feedback).toBe('app: нет package.json');
    expect(payload.notice?.feedback).toContain('timed out');
  });

  it('при равном created_at маркеров решает rowid: успех, вставленный вторым, подавляет ошибку', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    const same = '2026-06-01T11:00:00.000Z';

    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.failed,
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'клон оборвался на полсекунде',
      at: same,
    });
    seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.success,
      context: SyntheticDevopsContext.repos_edited,
      at: same,
    });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });

    expect(response.json() as StatusPayload).toEqual({ status: 'idle' });
  });
});

describe('GET /issues/:id/devops/run', () => {
  it('возвращает последний прогон с логами и событиями', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const sse = new RecordingSseHub();
    const app = makeApp(db, {
      workspaceRoot: root,
      sse,
      devopsFactory: factoryReturning(
        { success: true, instructions: '# Run', stats: null },
        [{
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'готово' },
        }],
      ),
    });

    await app.inject({ method: 'POST', url: `${ENDPOINT}/${issueId}/devops` });
    await waitForStatus(app, issueId, 'success');

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/run`,
    });
    expect(response.statusCode).toBe(200);
    const payload = response.json();
    expect(payload.step).toBe('devops');
    expect(payload.stdout).toContain('devops stdout');
    expect(payload).not.toHaveProperty('events');
    expect(payload).toHaveProperty('sessionId');
  });

  it('404: прогона ещё нет', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });

    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/run`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('сессия стримится SSE с адресом задачи issue.<id>.devops', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    makeClone(root, issueId);
    const sse = new RecordingSseHub();
    const app = makeApp(db, {
      workspaceRoot: root,
      sse,
      devopsFactory: factoryReturning(
        { success: true, instructions: '# Run', stats: null },
        [{ type: 'thinking', thinking: 'думаю' }],
      ),
    });

    await app.inject({ method: 'POST', url: `${ENDPOINT}/${issueId}/devops` });
    await waitForStatus(app, issueId, 'success');

    const sessionId = SessionAddress.forIssueRun(issueId, 'devops').toString();
    const stepEvents = sse.events.filter(
      (event) => event.type === 'step_event' && event.stepRunId === sessionId,
    );
    expect(stepEvents.length).toBeGreaterThan(0);
    expect(sse.events.some((event) => event.type === 'log')).toBe(true);
  });

  it('при равном created_at прогонов решает rowid: отдаётся второй вставленный', async () => {
    const db = createDb(':memory:');
    const root = tempRoot();
    const issueId = seedIssue(db);
    const app = makeApp(db, { workspaceRoot: root });
    const same = '2026-06-01T12:00:00.000Z';

    seedDevopsRun(db, issueId, {
      attempt: 1,
      status: StepRunStatus.success,
      context: 'manual',
      at: same,
    });
    const second = seedDevopsRun(db, issueId, {
      attempt: 2,
      status: StepRunStatus.failed,
      context: 'post-prepare',
      feedback: 'app: нет package.json',
      at: same,
    });

    const run = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/run`,
    });

    expect(run.statusCode).toBe(200);
    expect((run.json() as { id: string }).id).toBe(second);

    const status = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    const payload = status.json() as StatusPayload;

    expect(payload.runId).toBe(second);
    expect(payload.status).toBe('failed');
  });
});

type StatusPayload = {
  status: 'idle' | 'running' | 'success' | 'failed';
  runId?: string;
  feedback?: string;
  notice?: {
    context: string;
    feedback: string;
    at: string;
    status: string;
  };
};

async function waitForStatus(
  app: ReturnType<typeof buildApp>,
  issueId: string,
  expected: StatusPayload['status'],
): Promise<StatusPayload> {
  let last: StatusPayload = { status: 'idle' };
  await waitFor(async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${ENDPOINT}/${issueId}/devops/status`,
    });
    last = response.json() as StatusPayload;
    return last.status === expected;
  });
  return last;
}

function seedDevopsRun(
  db: Db,
  issueId: string,
  run: {
    attempt: number;
    status: StepRunStatus;
    context: string;
    at: string;
    feedback?: string;
    updatedAt?: string;
    step?: PipelineStep;
  },
): string {
  const id = randomUUID();
  db.insert(stepRuns)
    .values({
      id,
      issue_id: issueId,
      iteration_id: null,
      step: run.step ?? PipelineStep.devops,
      attempt: run.attempt,
      status: run.status,
      context: run.context,
      feedback: run.feedback ?? null,
      created_at: run.at,
      updated_at: run.updatedAt ?? run.at,
    })
    .run();
  return id;
}
