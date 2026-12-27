import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PipelineStep,
  SessionNoticeLevel,
  SessionNoticeReason,
  StepRunStatus,
  type PiLiveEvent,
} from '@issue-resolver/shared';
import { createDb } from '../src/db/client';
import { issues } from '../src/db/schema';
import { startAgentSession } from '../src/pi/agent-session';
import { RpcSessionParser } from '../src/pi/rpc-runner';
import { InMemorySseHub } from '../src/sse/hub';
import { settleManagerRun } from '../src/workflow/manager-run/settle';
import type {
  ManagerRunDeps,
  RunManagerAgentInput,
} from '../src/workflow/manager-run/types';
import { createStepRun, getStepRun } from '../src/repositories/step-runs.repo';
import { listStepNotices } from '../src/repositories/step-notices.repo';
import { isNoticeSignal } from '../src/pi/session-signals';

vi.mock('../src/workflow/report-page', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/workflow/report-page')>()),
  rebuildReportPage: async () => ({ ok: false, warnings: [], embed: '' }),
}));
vi.mock('../src/workflow/report-archive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/workflow/report-archive')>()),
  reportArtifactsPresent: () => ({ md: true, html: false }),
}));

const MAX_TOKENS_TEXT =
  'ответ оборван лимитом вывода модели (maxTokens) — ход закончился без tool-call';
const TRUNCATED_FEEDBACK =
  'report.html не собран движком: прогон оборван лимитом вывода модели (maxTokens) — ход закончился на размышлении';

describe('RpcSessionParser — структурный сигнал maxTokens', () => {
  it('stopReason=length → notice с reason=max_tokens', () => {
    const events: PiLiveEvent[] = [];
    const parser = new RpcSessionParser({
      onEvent: (event) => events.push(event),
    });

    parser.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'length' },
    });

    const notices = events.filter(isNoticeSignal);
    expect(notices).toHaveLength(1);
    expect(notices[0].reason).toBe(SessionNoticeReason.max_tokens);
  });

  it('stopReason=stop не порождает notice', () => {
    const events: PiLiveEvent[] = [];
    const parser = new RpcSessionParser({
      onEvent: (event) => events.push(event),
    });

    parser.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'stop' },
    });

    expect(events.filter(isNoticeSignal)).toEqual([]);
  });
});

async function settleWithNotice(notice: {
  level: SessionNoticeLevel;
  message: string;
  reason?: SessionNoticeReason;
}) {
  const db = createDb(':memory:');
  db.insert(issues)
    .values({
      id: 'issue-1',
      title: 'T',
      pipeline_steps: [PipelineStep.manager],
      status: 'running',
      created_at: '2026-12-25T00:00:00Z',
      updated_at: '2026-12-25T00:00:00Z',
    })
    .run();
  const run = await createStepRun(db, {
    issueId: 'issue-1',
    iterationId: null,
    step: PipelineStep.manager,
    attempt: 1,
    context: 'manager',
  });
  const session = startAgentSession(
    { sse: new InMemorySseHub() },
    { issueId: 'issue-1', sessionId: 'issue.issue-1.manager' },
  );
  session.callbacks.onEvent({ type: 'notice', ...notice });
  const input: RunManagerAgentInput = {
    issueId: 'issue-1',
    containerName: 'container',
    hostDir: mkdtempSync(join(tmpdir(), 'ir-settle-')),
    issueTitle: 'T',
    description: '',
    repoPaths: [],
  };
  await settleManagerRun({ db } as unknown as ManagerRunDeps, input, {
    session,
    stepRunId: run.id,
    startedAt: Date.now(),
    state: {
      status: StepRunStatus.success,
      failure: undefined,
      anchorPath: null,
      doc: null,
    },
  });
  return { db, runId: run.id };
}

describe('settleManagerRun — truncated без сканирования текста', () => {
  it('notice с reason=max_tokens даёт feedback про лимит вывода', async () => {
    const { db, runId } = await settleWithNotice({
      level: SessionNoticeLevel.warning,
      message: MAX_TOKENS_TEXT,
      reason: SessionNoticeReason.max_tokens,
    });

    expect((await getStepRun(db, runId))?.feedback).toBe(TRUNCATED_FEEDBACK);
    const notices = listStepNotices(db, runId);
    expect(notices).toHaveLength(1);
    expect(notices[0].reason).toBe(SessionNoticeReason.max_tokens);
  });

  it('тот же текст без reason не считается truncation', async () => {
    const { db, runId } = await settleWithNotice({
      level: SessionNoticeLevel.warning,
      message: MAX_TOKENS_TEXT,
    });

    expect((await getStepRun(db, runId))?.feedback).toBe(
      'страница не собрана: report.md пуст',
    );
  });

  it('другой notice с reason не считается truncation', async () => {
    const { db, runId } = await settleWithNotice({
      level: SessionNoticeLevel.error,
      message: 'что-то ещё пошло не так',
    });

    expect((await getStepRun(db, runId))?.feedback).toBe(
      'страница не собрана: report.md пуст',
    );
  });
});