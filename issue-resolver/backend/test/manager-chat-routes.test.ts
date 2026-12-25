import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { TaskStatus } from '@issue-resolver/shared';
import type { PiLiveEvent, StepExecutionResult } from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { issues, iterations, managerChats } from '../src/db/schema';
import { FakePiRunner } from '../src/pi/runner';
import { PROPOSE_ITERATION_TITLE } from '../src/pi/propose-iteration-extension';
import {
  markManagerAskActive,
  unmarkManagerAskActive,
} from '../src/workflow/manager-ask';

const ISSUES = '/issue-resolver/api/v1/issues';
const NOW = '2026-06-01T00:00:00.000Z';

function makeEnv(): {
  db: Db;
  root: string;
  pi: FakePiRunner;
  app: ReturnType<typeof buildApp>;
  cleanup: () => Promise<void>;
} {
  const db = createDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'ir-manager-chat-'));
  const pi = new FakePiRunner();
  const app = buildApp(db, { pi, workspaceRoot: root });
  return {
    db,
    root,
    pi,
    app,
    cleanup: async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function seedIssue(db: Db): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Чат с менеджером',
      description: 'описание',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'completed',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return issueId;
}

async function waitFor<T>(
  probe: () => T | undefined,
  timeoutMs = 2000,
  stepMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error('waitFor: таймаут ожидания условия');
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function chatRow(db: Db, chatId: string) {
  return db
    .select()
    .from(managerChats)
    .where(eq(managerChats.id, chatId))
    .get();
}

function waitForChat(db: Db, chatId: string) {
  return waitFor(() => {
    const row = chatRow(db, chatId);
    return row && row.status !== 'running' ? row : undefined;
  });
}

function waitForTerminalIteration(db: Db, iterationId: string) {
  return waitFor(() => {
    const row = db
      .select()
      .from(iterations)
      .where(eq(iterations.id, iterationId))
      .get();
    const status = row?.status;
    return status &&
      status !== TaskStatus.running &&
      status !== TaskStatus.pending &&
      status !== TaskStatus.preparing
      ? status
      : undefined;
  });
}

function askResult(): StepExecutionResult {
  return {
    step: 'manager',
    exitCode: 0,
    report: null,
    stdout: '',
    stderr: '',
  };
}

function answerEnd(value: string): PiLiveEvent {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: value }],
    },
  };
}

function proposeEvent(questionId: string, context: string): PiLiveEvent {
  return {
    type: 'extension_ui_request',
    id: questionId,
    method: 'confirm',
    title: PROPOSE_ITERATION_TITLE,
    message: context,
  };
}

async function askWithProposal(
  env: ReturnType<typeof makeEnv>,
  issueId: string,
  questionId: string,
  context: string,
): Promise<string> {
  env.pi.enqueue(askResult(), [proposeEvent(questionId, context)]);
  const response = await env.app.inject({
    method: 'POST',
    url: `${ISSUES}/${issueId}/manager/ask`,
    payload: { question: 'Что дальше?' },
  });
  expect(response.statusCode).toBe(202);
  const chatId = response.json().chatId as string;
  await waitForChat(env.db, chatId);
  return chatId;
}

describe('POST /issues/:id/manager/ask', () => {
  it('отвечает 202 с askRunId и chatId, чат завершается success с ответом', async () => {
    const { db, pi, app, cleanup } = makeEnv();
    try {
      const issueId = seedIssue(db);
      pi.enqueue(askResult(), [answerEnd('Итог: всё работает')]);

      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ask`,
        payload: { question: 'Что дальше?' },
      });

      expect(response.statusCode).toBe(202);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.askRunId).toBe(`issue.${issueId}.manager-ask`);
      expect(typeof body.chatId).toBe('string');

      const chat = await waitForChat(db, body.chatId);
      expect(chat.status).toBe('success');
      expect(chat.answer).toBe('Итог: всё работает');
      expect(chat.question).toBe('Что дальше?');
      expect(chat.ask_run_id).toBe(body.askRunId);

      const list = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${issueId}/manager/chat`,
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().active).toBe(false);
      expect(list.json().chats).toHaveLength(1);
      expect(list.json().chats[0].id).toBe(body.chatId);
      expect(list.json().chats[0].sessionId).toBe(
        `issue.${issueId}.manager-ask`,
      );
      expect(list.json().chats[0]).not.toHaveProperty('events');
    } finally {
      await cleanup();
    }
  });

  it('неизвестная задача → 404', async () => {
    const { app, cleanup } = makeEnv();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${randomUUID()}/manager/ask`,
        payload: { question: 'Что дальше?' },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'issue not found' });
    } finally {
      await cleanup();
    }
  });

  it('пустой вопрос → 400', async () => {
    const { db, app, cleanup } = makeEnv();
    try {
      const issueId = seedIssue(db);
      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ask`,
        payload: { question: '   ' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'question is required' });
    } finally {
      await cleanup();
    }
  });

  it('активный ask → 409', async () => {
    const { db, app, cleanup } = makeEnv();
    const issueId = seedIssue(db);
    markManagerAskActive(issueId);
    try {
      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ask`,
        payload: { question: 'Что дальше?' },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: 'manager ask already active' });
    } finally {
      unmarkManagerAskActive(issueId);
      await cleanup();
    }
  });
});

describe('GET /issues/:id/manager/chat', () => {
  it('пустая история → { chats: [], active: false }', async () => {
    const { db, app, cleanup } = makeEnv();
    try {
      const issueId = seedIssue(db);
      const response = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${issueId}/manager/chat`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        chats: [],
        active: false,
        pending_proposal: null,
      });
    } finally {
      await cleanup();
    }
  });

  it('неизвестная задача → 404', async () => {
    const { app, cleanup } = makeEnv();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${randomUUID()}/manager/chat`,
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await cleanup();
    }
  });

  it('отдаёт pending_proposal текущего предложения, не потребляя его', async () => {
    const env = makeEnv();
    const { db, app, cleanup } = env;
    try {
      const issueId = seedIssue(db);
      const questionId = `q-${randomUUID()}`;
      await askWithProposal(env, issueId, questionId, 'Доработать X');

      const expected = {
        id: questionId,
        title: PROPOSE_ITERATION_TITLE,
        message: 'Доработать X',
      };
      const first = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${issueId}/manager/chat`,
      });
      expect(first.json().pending_proposal).toEqual(expected);
      const second = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${issueId}/manager/chat`,
      });
      expect(second.json().pending_proposal).toEqual(expected);

      const otherIssueId = seedIssue(db);
      const other = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${otherIssueId}/manager/chat`,
      });
      expect(other.json().pending_proposal).toBeNull();

      const answer = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ui-response`,
        payload: { id: questionId, confirmed: true },
      });
      expect(typeof answer.json().iterationId).toBe('string');
      const after = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${issueId}/manager/chat`,
      });
      expect(after.json().pending_proposal).toBeNull();
      await waitForTerminalIteration(db, answer.json().iterationId);
    } finally {
      await cleanup();
    }
  });
});

describe('POST /issues/:id/manager/ui-response', () => {
  it('подтверждённое предложение создаёт итерацию с контекстом', async () => {
    const env = makeEnv();
    const { db, app, cleanup } = env;
    try {
      const issueId = seedIssue(db);
      const questionId = `q-${randomUUID()}`;
      await askWithProposal(env, issueId, questionId, 'Доработать X');

      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ui-response`,
        payload: { id: questionId, confirmed: true },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.responded).toBe(true);
      expect(typeof body.iterationId).toBe('string');

      const row = db
        .select()
        .from(iterations)
        .where(eq(iterations.id, body.iterationId))
        .get();
      expect(row?.context).toBe('Доработать X');
      expect(row?.issue_id).toBe(issueId);
      expect(row?.number).toBe(1);
      await waitForTerminalIteration(db, body.iterationId);
    } finally {
      await cleanup();
    }
  });

  it('отклонённое предложение не создаёт итерацию', async () => {
    const env = makeEnv();
    const { db, app, cleanup } = env;
    try {
      const issueId = seedIssue(db);
      const questionId = `q-${randomUUID()}`;
      await askWithProposal(env, issueId, questionId, 'Доработать Y');

      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ui-response`,
        payload: { id: questionId, cancelled: true },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.iterationId).toBeUndefined();
      expect(
        db
          .select()
          .from(iterations)
          .where(eq(iterations.issue_id, issueId))
          .all(),
      ).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it('без id → 400, без value/confirmed/cancelled → 400', async () => {
    const { db, app, cleanup } = makeEnv();
    try {
      const issueId = seedIssue(db);
      const noId = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ui-response`,
        payload: { confirmed: true },
      });
      expect(noId.statusCode).toBe(400);
      expect(noId.json()).toEqual({ error: 'id is required' });

      const noAnswer = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ui-response`,
        payload: { id: 'q1' },
      });
      expect(noAnswer.statusCode).toBe(400);
      expect(noAnswer.json()).toEqual({
        error: 'value, confirmed or cancelled is required',
      });
    } finally {
      await cleanup();
    }
  });

  it('неизвестная задача → 404', async () => {
    const { app, cleanup } = makeEnv();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${randomUUID()}/manager/ui-response`,
        payload: { id: 'q1', confirmed: true },
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await cleanup();
    }
  });

  it('ответ без живого предложения просто фиксируется', async () => {
    const { db, app, cleanup } = makeEnv();
    try {
      const issueId = seedIssue(db);
      const response = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueId}/manager/ui-response`,
        payload: { id: `q-${randomUUID()}`, confirmed: true },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.responded).toBe(false);
      expect(body.iterationId).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it('чужой issue не уничтожает предложение: оно остаётся отвечаемым', async () => {
    const env = makeEnv();
    const { db, app, cleanup } = env;
    try {
      const issueA = seedIssue(db);
      const issueB = seedIssue(db);
      const questionId = `q-${randomUUID()}`;
      await askWithProposal(env, issueA, questionId, 'Доработать Z');

      const cross = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueB}/manager/ui-response`,
        payload: { id: questionId, confirmed: true },
      });
      expect(cross.statusCode).toBe(200);
      expect(cross.json().responded).toBe(false);
      expect(cross.json().iterationId).toBeUndefined();
      expect(
        db
          .select()
          .from(iterations)
          .where(eq(iterations.issue_id, issueB))
          .all(),
      ).toHaveLength(0);

      const stillPending = await app.inject({
        method: 'GET',
        url: `${ISSUES}/${issueA}/manager/chat`,
      });
      expect(stillPending.json().pending_proposal).toEqual({
        id: questionId,
        title: PROPOSE_ITERATION_TITLE,
        message: 'Доработать Z',
      });

      const own = await app.inject({
        method: 'POST',
        url: `${ISSUES}/${issueA}/manager/ui-response`,
        payload: { id: questionId, confirmed: true },
      });
      expect(own.statusCode).toBe(200);
      const iterationId = own.json().iterationId;
      expect(typeof iterationId).toBe('string');
      const row = db
        .select()
        .from(iterations)
        .where(eq(iterations.id, iterationId))
        .get();
      expect(row?.context).toBe('Доработать Z');
      await waitForTerminalIteration(db, iterationId);
    } finally {
      await cleanup();
    }
  });
});
