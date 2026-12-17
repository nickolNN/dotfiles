import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PipelineStep } from '@issue-resolver/shared';
import type { SessionEvent, StepExecutionResult } from '@issue-resolver/shared';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { issues } from '../src/db/schema';
import { FakePiRunner } from '../src/pi/runner';
import { PROPOSE_ITERATION_TITLE } from '../src/pi/propose-iteration-extension';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { InMemorySseHub } from '../src/sse/hub';
import {
  createManagerChat,
  getManagerChat,
} from '../src/repositories/manager-chats.repo';
import {
  finalAssistantText,
  isManagerAskActive,
  markManagerAskActive,
  PENDING_PROPOSAL_TTL_MS,
  peekPendingProposalForIssue,
  runManagerAskAgent,
  takePendingProposal,
  unmarkManagerAskActive,
} from '../src/workflow/manager-ask';
import type { ManagerAskDeps, RunManagerAskInput } from '../src/workflow/manager-ask';

const NOW = '2026-06-01T00:00:00.000Z';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function askResult(events: SessionEvent[], exitCode = 0): StepExecutionResult {
  return {
    step: PipelineStep.manager,
    exitCode,
    report: null,
    stdout: '',
    stderr: '',
    events,
  };
}

const text = (value: string): SessionEvent => ({ type: 'text', text: value });

const toolUse: SessionEvent = {
  type: 'tool_use',
  toolCallId: 't1',
  toolName: 'bash',
  args: { command: 'ls' },
};

const toolResult: SessionEvent = {
  type: 'tool_result',
  toolCallId: 't1',
  toolName: 'bash',
  isError: false,
  durationMs: 5,
  resultText: 'ok',
};

function makeEnv(): {
  db: Db;
  root: string;
  pi: FakePiRunner;
  deps: ManagerAskDeps;
  issueId: string;
} {
  const db = createDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'ir-manager-ask-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const pi = new FakePiRunner();
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Чат с менеджером',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'completed',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  const deps: ManagerAskDeps = {
    pi,
    sse: new InMemorySseHub(),
    control: new InMemoryStepSessionRegistry(),
    workspaceRoot: root,
    db,
  };
  return { db, root, pi, deps, issueId };
}

async function makeInput(
  env: ReturnType<typeof makeEnv>,
  question = 'Что дальше?',
): Promise<RunManagerAskInput> {
  const chat = await createManagerChat(env.db, {
    issueId: env.issueId,
    question,
    askRunId: `issue.${env.issueId}.manager-ask`,
  });
  return {
    issueId: env.issueId,
    containerName: 'c',
    hostDir: join(env.root, env.issueId),
    issueTitle: 'Чат с менеджером',
    description: 'описание',
    repoPaths: [],
    question,
    chatId: chat.id,
  };
}

async function runAskWithProposal(
  env: ReturnType<typeof makeEnv>,
  questionId: string,
  context: string,
): Promise<RunManagerAskInput> {
  const input = await makeInput(env);
  env.pi.enqueue(
    askResult([
      {
        type: 'question',
        id: questionId,
        method: 'confirm',
        title: PROPOSE_ITERATION_TITLE,
        message: context,
      },
    ]),
  );
  await runManagerAskAgent(env.deps, input);
  return input;
}

describe('finalAssistantText', () => {
  it('joins all text events when there are no tool events', () => {
    expect(finalAssistantText([text('раз'), text('два')])).toBe('раз\nдва');
  });

  it('keeps only the text after the last tool event', () => {
    const events = [text('рано'), toolUse, toolResult, text('Итог: да'), text('хвост')];
    expect(finalAssistantText(events)).toBe('Итог: да\nхвост');
  });

  it('returns empty for no events and for tools without trailing text', () => {
    expect(finalAssistantText([])).toBe('');
    expect(finalAssistantText([text('рано'), toolUse, toolResult])).toBe('');
  });
});

describe('runManagerAskAgent', () => {
  it('spawns an ask run with read/bash plus the manager tools, managerAsk and the task-manager skill', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    env.pi.enqueue(askResult([text('Ответ')]));

    await runManagerAskAgent(env.deps, input);

    expect(env.pi.calls).toHaveLength(1);
    const call = env.pi.calls[0];
    expect(call?.options).toMatchObject({
      cwd: input.hostDir,
      tools: ['read', 'bash', 'propose_iteration', 'append_task_notes'],
      managerAsk: true,
      skills: ['task-manager'],
      stepRunId: `issue.${env.issueId}.manager-ask`,
      issueId: env.issueId,
    });
    expect(call?.prompt).toContain('## User question');
    expect(call?.prompt).toContain('Что дальше?');
    expect(call?.prompt).toContain('CHAT mode');
    expect(isManagerAskActive(env.issueId)).toBe(false);
  });

  it('finishes the chat row with the trailing text answer on success', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    env.pi.enqueue(
      askResult([text('черновик'), toolUse, toolResult, text('Итог: всё работает')]),
    );

    await runManagerAskAgent(env.deps, input);

    const chat = await getManagerChat(env.db, input.chatId);
    expect(chat?.status).toBe('success');
    expect(chat?.answer).toBe('Итог: всё работает');
  });

  it('falls back to the no-answer placeholder when the agent stayed silent', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    env.pi.enqueue(askResult([]));

    await runManagerAskAgent(env.deps, input);

    const chat = await getManagerChat(env.db, input.chatId);
    expect(chat?.status).toBe('success');
    expect(chat?.answer).toBe('(менеджер не ответил)');
  });

  it('marks the chat failed on a non-zero exit code', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    env.pi.enqueue(askResult([text('обрыв')], 1));

    await runManagerAskAgent(env.deps, input);

    const chat = await getManagerChat(env.db, input.chatId);
    expect(chat?.status).toBe('failed');
    expect(chat?.answer).toBe('обрыв');
    expect(isManagerAskActive(env.issueId)).toBe(false);
  });

  it('marks the chat failed with a null answer when the run throws', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    class ThrowingPi extends FakePiRunner {
      override run(): Promise<StepExecutionResult> {
        return Promise.reject(new Error('boom'));
      }
    }
    const deps = { ...env.deps, pi: new ThrowingPi() };

    await runManagerAskAgent(deps, input);

    const chat = await getManagerChat(env.db, input.chatId);
    expect(chat?.status).toBe('failed');
    expect(chat?.answer).toBeNull();
    expect(isManagerAskActive(env.issueId)).toBe(false);
  });

  it('skips the run while another ask is active and settles the chat failed', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    markManagerAskActive(env.issueId);
    try {
      await runManagerAskAgent(env.deps, input);
      expect(env.pi.calls).toHaveLength(0);
      const chat = await getManagerChat(env.db, input.chatId);
      expect(chat?.status).toBe('failed');
      expect(chat?.answer).toBeNull();
    } finally {
      unmarkManagerAskActive(env.issueId);
    }
  });

  it('two concurrent asks: exactly one runs, the loser chat settles failed', async () => {
    const env = makeEnv();
    const input1 = await makeInput(env, 'Первый?');
    const input2 = await makeInput(env, 'Второй?');
    env.pi.enqueue(askResult([text('Итог: один')]));

    const first = runManagerAskAgent(env.deps, input1);
    const second = runManagerAskAgent(env.deps, input2);
    await Promise.all([first, second]);

    expect(env.pi.calls).toHaveLength(1);
    const chat1 = await getManagerChat(env.db, input1.chatId);
    const chat2 = await getManagerChat(env.db, input2.chatId);
    expect(chat1?.status).toBe('success');
    expect(chat1?.answer).toBe('Итог: один');
    expect(chat2?.status).toBe('failed');
    expect(chat2?.answer).toBeNull();
    expect(isManagerAskActive(env.issueId)).toBe(false);
  });

  it('stores a pending proposal when the confirm question arrives', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    const questionId = `q-${randomUUID()}`;
    env.pi.enqueue(
      askResult([
        {
          type: 'question',
          id: questionId,
          method: 'confirm',
          title: PROPOSE_ITERATION_TITLE,
          message: 'Доработать X',
        },
        text('Предложил итерацию'),
      ]),
    );

    await runManagerAskAgent(env.deps, input);

    expect(takePendingProposal(questionId, env.issueId)).toEqual({
      issueId: env.issueId,
      title: PROPOSE_ITERATION_TITLE,
      context: 'Доработать X',
      createdAt: expect.any(Number),
    });
    expect(takePendingProposal(questionId, env.issueId)).toBeUndefined();
  });

  it('ignores confirm questions with a different title', async () => {
    const env = makeEnv();
    const input = await makeInput(env);
    const questionId = `q-${randomUUID()}`;
    env.pi.enqueue(
      askResult([
        {
          type: 'question',
          id: questionId,
          method: 'confirm',
          title: 'Другой вопрос',
          message: 'не предложение',
        },
      ]),
    );

    await runManagerAskAgent(env.deps, input);

    expect(takePendingProposal(questionId, env.issueId)).toBeUndefined();
  });

  it('a take for another issue leaves the proposal answerable', async () => {
    const env = makeEnv();
    const questionId = `q-${randomUUID()}`;
    await runAskWithProposal(env, questionId, 'Доработать X');

    expect(takePendingProposal(questionId, randomUUID())).toBeUndefined();
    expect(takePendingProposal(questionId, env.issueId)).toMatchObject({
      issueId: env.issueId,
      context: 'Доработать X',
    });
  });

  it('peek returns the current proposal without consuming it', async () => {
    const env = makeEnv();
    const questionId = `q-${randomUUID()}`;
    await runAskWithProposal(env, questionId, 'Доработать X');

    const peeked = peekPendingProposalForIssue(env.issueId);
    expect(peeked?.id).toBe(questionId);
    expect(peeked?.proposal).toMatchObject({
      title: PROPOSE_ITERATION_TITLE,
      context: 'Доработать X',
    });
    expect(peekPendingProposalForIssue(randomUUID())).toBeNull();
    expect(takePendingProposal(questionId, env.issueId)).toBeDefined();
  });

  it('an unanswered proposal expires after the TTL', async () => {
    const env = makeEnv();
    const questionId = `q-${randomUUID()}`;
    await runAskWithProposal(env, questionId, 'Доработать X');

    try {
      vi.setSystemTime(Date.now() + PENDING_PROPOSAL_TTL_MS - 1000);
      expect(peekPendingProposalForIssue(env.issueId)?.id).toBe(questionId);
      vi.setSystemTime(Date.now() + 2000);
      expect(takePendingProposal(questionId, env.issueId)).toBeUndefined();
      expect(peekPendingProposalForIssue(env.issueId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
