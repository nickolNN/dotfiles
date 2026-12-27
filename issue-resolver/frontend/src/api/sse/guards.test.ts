import { describe, expect, it } from 'vitest';
import { isPiLiveEvent, isSessionStats, parsePiLiveEvent } from './guards';
import {
  piCompactionEnd,
  piMessageStart,
  piQuestion,
  piRetryStart,
  piText,
  piToolResult,
  piToolUse,
} from '../../test/pi-fixtures';

describe('sse/guards — pi live events', () => {
  it('принимает message_end с assistant-сообщением', () => {
    const event = piText('Привет');
    expect(isPiLiveEvent(event)).toBe(true);
    expect(parsePiLiveEvent(event)).toEqual(event);
  });

  it('принимает message_start и message_update', () => {
    expect(isPiLiveEvent(piMessageStart())).toBe(true);
    expect(
      isPiLiveEvent({
        type: 'message_update',
        usage: { input: 1, output: 1 },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' },
      }),
    ).toBe(true);
  });

  it('отклоняет message_update без assistantMessageEvent', () => {
    expect(isPiLiveEvent({ type: 'message_update', usage: {} })).toBe(false);
    expect(parsePiLiveEvent({ type: 'message_update' })).toBeNull();
  });

  it('принимает tool_execution_start/end и отклоняет без toolCallId', () => {
    expect(isPiLiveEvent(piToolUse('c1', 'bash', { command: 'ls' }))).toBe(true);
    expect(isPiLiveEvent(piToolResult('c1', 'bash', 'out'))).toBe(true);
    expect(isPiLiveEvent({ type: 'tool_execution_start', toolName: 'bash' })).toBe(false);
    expect(
      isPiLiveEvent({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash' }),
    ).toBe(false);
  });

  it('принимает extension_ui_request с id и method', () => {
    expect(isPiLiveEvent(piQuestion('q1', 'confirm', 'Вопрос'))).toBe(true);
    expect(isPiLiveEvent({ type: 'extension_ui_request', id: 'q1' })).toBe(false);
  });

  it('принимает compaction_end и auto_retry_start', () => {
    expect(isPiLiveEvent(piCompactionEnd('summary'))).toBe(true);
    expect(isPiLiveEvent(piRetryStart())).toBe(true);
    expect(
      isPiLiveEvent({ type: 'compaction_end', reason: 'threshold', aborted: false }),
    ).toBe(false);
  });

  it('пропускает неизвестный тип как UnknownPiEvent', () => {
    expect(isPiLiveEvent({ type: 'future_event', foo: 1 })).toBe(true);
  });

  it('отклоняет не-объекты и объекты без строкового type', () => {
    expect(isPiLiveEvent(null)).toBe(false);
    expect(isPiLiveEvent('text')).toBe(false);
    expect(isPiLiveEvent({ type: 42 })).toBe(false);
    expect(parsePiLiveEvent({})).toBeNull();
  });
});

describe('sse/guards — isSessionStats', () => {
  const STATS = {
    userMessages: 1,
    assistantMessages: 2,
    toolCalls: 3,
    toolResults: 3,
    totalMessages: 6,
    tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 },
    cost: 0.01,
    contextUsage: { tokens: 30, contextWindow: 200000, percent: 0.015 },
  };

  it('принимает корректную статистику', () => {
    expect(isSessionStats(STATS)).toBe(true);
    expect(isSessionStats({ ...STATS, cost: null, contextUsage: null })).toBe(true);
  });

  it('отклоняет статистику без счётчиков или токенов', () => {
    expect(isSessionStats({ ...STATS, toolCalls: '3' })).toBe(false);
    expect(isSessionStats({ ...STATS, tokens: { input: 1 } })).toBe(false);
    expect(isSessionStats(null)).toBe(false);
  });
});
