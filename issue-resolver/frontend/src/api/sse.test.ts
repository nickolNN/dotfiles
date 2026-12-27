import { describe, expect, it } from 'vitest';
import { StepRunStatus } from '@issue-resolver/shared';
import type { PiLiveEvent, SSEEvent } from '@issue-resolver/shared';
import {
  parseAgentEventPayload,
  parseIssueDeletedPayload,
  parseIssueDeletingPayload,
  parseStepEventPayload,
  parseStepStatusPayload,
  parseWorkspaceProgressPayload,
} from './sse';
import {
  piCompactionStart,
  piQuestion,
  piText,
  piThinking,
  piToolResult,
  piToolUse,
} from '../test/pi-fixtures';

describe('parseStepEventPayload — pi-native live event', () => {
  it.each<PiLiveEvent>([
    piThinking('размышляю'),
    piText('привет'),
    piQuestion('q-1', 'select', 'Какой подход?', { options: ['a', 'b'] }),
    piToolUse('t-1', 'bash', { command: 'ls' }),
    piToolResult('t-1', 'bash', 'ok', false, 5),
    piCompactionStart('manual'),
  ])('принимает pi-событие $type', (event) => {
    const result = parseStepEventPayload(JSON.stringify(event));
    expect(result).not.toBeNull();
    expect(result?.event).toEqual(event);
  });

  it('достаёт stepRunId/agentId, если они присутствуют в записи', () => {
    const result = parseStepEventPayload(
      JSON.stringify({ ...piText('исполнитель'), stepRunId: 'run-1', agentId: 'run-1/worker/0' }),
    );
    expect(result?.stepRunId).toBe('run-1');
    expect(result?.agentId).toBe('run-1/worker/0');
    expect(result?.event.type).toBe('message_end');
  });

  it('принимает question_answered и notice-подобные служебные события', () => {
    const answered: PiLiveEvent = { type: 'question_answered', questionId: 'q-1', answer: 'вариант-a' };
    expect(parseStepEventPayload(JSON.stringify(answered))?.event).toEqual(answered);
    const notify: PiLiveEvent = {
      type: 'extension_ui_request',
      id: 'n',
      method: 'notify',
      message: 'ок',
      notifyType: 'warning',
    };
    expect(parseStepEventPayload(JSON.stringify(notify))?.event).toEqual(notify);
  });

  it('отбрасывает известный тип без обязательных полей', () => {
    expect(parseStepEventPayload(JSON.stringify({ type: 'message_end' }))).toBeNull();
    expect(
      parseStepEventPayload(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't', toolName: 'bash' })),
    ).toBeNull();
    expect(
      parseStepEventPayload(JSON.stringify({ type: 'extension_ui_request', id: 'q' })),
    ).toBeNull();
  });

  it('пропускает неизвестный тип как UnknownPiEvent', () => {
    const result = parseStepEventPayload(JSON.stringify({ type: 'future_event', x: 1 }));
    expect(result?.event).toEqual({ type: 'future_event', x: 1 });
  });

  it('отбрасывает битый JSON и запись без type', () => {
    expect(parseStepEventPayload('не json')).toBeNull();
    expect(parseStepEventPayload(JSON.stringify({ foo: 1 }))).toBeNull();
  });
});

describe('parseWorkspaceProgressPayload — шаг подготовки рабочей папки', () => {
  it('разбирает step/status/opt-поля', () => {
    expect(
      parseWorkspaceProgressPayload(
        JSON.stringify({ step: 'cloning', repo: 'owner/repo', status: 'running' }),
      ),
    ).toEqual({ step: 'cloning', repo: 'owner/repo', status: 'running' });
    expect(
      parseWorkspaceProgressPayload(
        JSON.stringify({ step: 'installing', status: 'error', message: 'boom' }),
      ),
    ).toEqual({ step: 'installing', status: 'error', message: 'boom' });
  });

  it('прокидывает devPort шага dev_server', () => {
    expect(
      parseWorkspaceProgressPayload(
        JSON.stringify({
          step: 'dev_server',
          repo: 'owner/repo',
          status: 'done',
          message: 'localhost:5173',
          devPort: 5173,
        }),
      ),
    ).toEqual({
      step: 'dev_server',
      repo: 'owner/repo',
      status: 'done',
      message: 'localhost:5173',
      devPort: 5173,
    });
    expect(
      parseWorkspaceProgressPayload(
        JSON.stringify({ step: 'dev_server', status: 'done', devPort: 'x' }),
      ),
    ).toEqual({ step: 'dev_server', status: 'done', devPort: undefined });
  });

  it('отбрасывает битый JSON и payload без step/status', () => {
    expect(parseWorkspaceProgressPayload('не json')).toBeNull();
    expect(parseWorkspaceProgressPayload(JSON.stringify({ status: 'done' }))).toBeNull();
    expect(parseWorkspaceProgressPayload(JSON.stringify({ step: 'ready' }))).toBeNull();
  });
});

describe('parseAgentEventPayload — per-agent поток', () => {
  it('разбирает pi-событие и достаёт agentId', () => {
    const result = parseAgentEventPayload(
      JSON.stringify({ ...piText('привет'), stepRunId: 'run-1/worker/1', agentId: 'run-1/worker/1' }),
    );
    expect(result?.stepRunId).toBe('run-1/worker/1');
    expect(result?.agentId).toBe('run-1/worker/1');
    expect(result?.event.type).toBe('message_end');
  });

  it('не теряет служебные типы (compaction)', () => {
    const result = parseAgentEventPayload(
      JSON.stringify({ ...piCompactionStart('manual'), agentId: 'run-1/worker/0' }),
    );
    expect(result?.event.type).toBe('compaction_start');
    expect(result?.agentId).toBe('run-1/worker/0');
  });

  it('отбрасывает SSE-конверт step_status и мусор', () => {
    expect(
      parseAgentEventPayload(JSON.stringify({ type: 'step_status', data: 'running' })),
    ).not.toBeNull();
    expect(parseAgentEventPayload('не json')).toBeNull();
    expect(parseAgentEventPayload(JSON.stringify({ foo: 1 }))).toBeNull();
  });
});

describe('parseIssueDeletingPayload / parseIssueDeletedPayload — фоновое удаление', () => {
  const envelope = (overrides: Partial<SSEEvent>): SSEEvent => ({
    type: 'issue_deleting',
    issueId: 'issue-1',
    data: JSON.stringify({ phase: 'stopping_processes' }),
    ts: '2026-10-13T00:00:00.000Z',
    ...overrides,
  });

  it('issue_deleting: issueId/ts из конверта, phase/message из data', () => {
    expect(parseIssueDeletingPayload(envelope({}))).toEqual({
      issueId: 'issue-1',
      phase: 'stopping_processes',
      ts: '2026-10-13T00:00:00.000Z',
    });
    expect(
      parseIssueDeletingPayload(
        envelope({ data: JSON.stringify({ phase: 'error', message: 'boom' }) }),
      ),
    ).toEqual({
      issueId: 'issue-1',
      phase: 'error',
      message: 'boom',
      ts: '2026-10-13T00:00:00.000Z',
    });
  });

  it('issue_deleting: битый JSON или нет phase → null', () => {
    expect(parseIssueDeletingPayload(envelope({ data: 'не json' }))).toBeNull();
    expect(parseIssueDeletingPayload(envelope({ data: JSON.stringify({}) }))).toBeNull();
  });

  it('issue_deleted: достаточно issueId из конверта', () => {
    expect(
      parseIssueDeletedPayload(
        envelope({ type: 'issue_deleted', data: JSON.stringify({ issueId: 'issue-1' }) }),
      ),
    ).toEqual({ issueId: 'issue-1', ts: '2026-10-13T00:00:00.000Z' });
  });
});

describe('parseStepStatusPayload — status из SSE step_status', () => {
  it.each([StepRunStatus.success, StepRunStatus.failed])(
    'достаёт доменный статус %s',
    (status) => {
      expect(parseStepStatusPayload(JSON.stringify({ status }))).toBe(status);
    },
  );

  it('отбрасывает битый JSON, не-объект и значение вне домена', () => {
    expect(parseStepStatusPayload('не json')).toBeNull();
    expect(parseStepStatusPayload(JSON.stringify('success'))).toBeNull();
    expect(parseStepStatusPayload(JSON.stringify({ status: 'done' }))).toBeNull();
    expect(parseStepStatusPayload(JSON.stringify({}))).toBeNull();
  });
});
