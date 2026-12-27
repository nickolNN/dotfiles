import { describe, expect, it } from 'vitest';
import {
  SessionNoticeLevel,
  SessionNoticeReason,
  type SSEEvent,
} from '@issue-resolver/shared';
import { startAgentSession } from '../src/pi/agent-session';

function harness() {
  const published: SSEEvent[] = [];
  const session = startAgentSession(
    { sse: { publish: (event) => published.push(event) } },
    { issueId: 'i', sessionId: 's' },
  );
  return { session, published };
}

describe('agent-session — pi владеет историей, блоба нет', () => {
  it('снапшот не содержит транскрипт-блоб, только notices', () => {
    const { session } = harness();
    session.callbacks.onEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' },
    });
    session.callbacks.onEvent({
      type: 'tool_execution_end',
      toolCallId: 'c',
      toolName: 'bash',
      isError: false,
      result: { content: [{ type: 'text', text: 'y'.repeat(50_000) }] },
    });
    const snap = session.snapshot();
    expect(snap).not.toHaveProperty('events');
    expect(snap.notices).toEqual([]);
  });

  it('pi-событие пробрасывается в SSE как есть (data = pi-событие)', () => {
    const { session, published } = harness();
    const event = {
      type: 'tool_execution_start',
      toolCallId: 'c',
      toolName: 'bash',
      args: { command: 'pwd' },
    };
    session.callbacks.onEvent(event);
    const stepEvents = published.filter((e) => e.type === 'step_event');
    expect(stepEvents).toHaveLength(1);
    expect(JSON.parse(stepEvents[0].data)).toEqual(event);
  });

  it('крупные tool_result не копятся в памяти прогона', () => {
    const { session } = harness();
    for (let i = 0; i < 200; i += 1) {
      session.callbacks.onEvent({
        type: 'tool_execution_end',
        toolCallId: `c${i}`,
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: 'y'.repeat(50_000) }] },
      });
    }
    expect(session.snapshot().notices).toEqual([]);
  });

  it('notice копится в снапшоте для структурного truncation', () => {
    const { session } = harness();
    session.callbacks.onEvent({
      type: 'notice',
      level: SessionNoticeLevel.warning,
      message: 'обрыв',
      reason: SessionNoticeReason.max_tokens,
    });
    const notices = session.snapshot().notices;
    expect(notices).toHaveLength(1);
    expect(notices[0].reason).toBe(SessionNoticeReason.max_tokens);
  });

  it('stdout/stderr держат хвост, а не весь вывод прогона', () => {
    const { session } = harness();
    const chunk = 'z'.repeat(64_000);
    for (let i = 0; i < 64; i += 1) session.callbacks.onStdout(chunk);
    for (let i = 0; i < 64; i += 1) session.callbacks.onStderr(chunk);
    const snap = session.snapshot();
    expect(snap.stdout.length).toBeLessThanOrEqual(512_000);
    expect(snap.stdout.endsWith('z')).toBe(true);
    expect(snap.stderr.length).toBeLessThanOrEqual(512_000);
  });
});
