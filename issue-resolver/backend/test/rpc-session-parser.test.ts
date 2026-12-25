import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PiLiveEvent, SessionStats } from '@issue-resolver/shared';
import { SessionNoticeReason } from '@issue-resolver/shared';
import { RpcSessionParser } from '../src/pi/rpc-runner';
import {
  isNoticeSignal,
  isUsageSignal,
} from '../src/pi/session-signals';

const collect = () => {
  const events: PiLiveEvent[] = [];
  const parser = new RpcSessionParser({
    onEvent: (event) => events.push(event),
  });
  return { events, parser };
};

describe('RpcSessionParser — passthrough pi-событий', () => {
  it('message_start/update/end пробрасываются как есть', () => {
    const { events, parser } = collect();
    const start = { type: 'message_start', message: { role: 'assistant' } };
    const update = {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' },
    };
    const end = { type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } };

    parser.handle(start);
    parser.handle(update);
    parser.handle(end);

    expect(events).toEqual([start, update, end]);
  });

  it('tool_execution_start/end/update пробрасываются как есть', () => {
    const { events, parser } = collect();
    const start = {
      type: 'tool_execution_start',
      toolCallId: 'c1',
      toolName: 'bash',
      args: { command: 'pwd' },
    };
    const end = {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'bash',
      isError: false,
      durationMs: 5,
      result: { content: [{ type: 'text', text: '/x' }] },
    };

    parser.handle(start);
    parser.handle(end);

    expect(events).toEqual([start, end]);
  });

  it('compaction/retry/queue/thinking_level/session_info/extension_error/bash/error пробрасываются', () => {
    const { events, parser } = collect();
    const raw = [
      { type: 'compaction_start', reason: 'threshold' },
      { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 },
      { type: 'queue_update', steering: ['стой'], followUp: [] },
      { type: 'thinking_level_changed', level: 'high' },
      { type: 'session_info_changed', name: 'исследование' },
      { type: 'extension_error', error: 'boom' },
      { type: 'bash_execution_update', delta: 'out\n' },
      { type: 'error', message: 'no api key' },
    ];
    for (const event of raw) parser.handle(event);
    expect(events).toEqual(raw);
  });

  it('extension_ui_request пробрасывается как есть (без трансляции в question)', () => {
    const { events, parser } = collect();
    const request = {
      type: 'extension_ui_request',
      id: 'ui-1',
      method: 'select',
      title: 'Выберите шаг',
      options: ['refine', 'resolve'],
    };
    parser.handle(request);
    expect(events).toEqual([request]);
  });

  it('command-ответы (get_state/get_session_stats) не пробрасываются', () => {
    const { events, parser } = collect();
    parser.handle({ type: 'response', command: 'get_state', data: { model: { id: 'm' } } });
    parser.handle({
      type: 'response',
      command: 'get_session_stats',
      success: true,
      data: { userMessages: 1 },
    });
    expect(events.filter((event) => event.type === 'response')).toEqual([]);
  });
});

describe('RpcSessionParser — stdout из text-дельт', () => {
  it('text_delta накапливается, text_end авторитетен, toolcall не попадает', () => {
    const parser = new RpcSessionParser();
    parser.handle({ type: 'message_start', message: { role: 'assistant' } });
    parser.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello ' },
    });
    parser.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'world' },
    });
    parser.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{"command":"pwd"}' },
    });
    parser.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'Hello world' },
    });
    expect(parser.stdout()).toBe('Hello world');
  });

  it('message_start сбрасывает накопитель между сообщениями', () => {
    const parser = new RpcSessionParser();
    parser.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'M1' },
    });
    parser.handle({ type: 'message_start', message: { role: 'assistant' } });
    parser.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'M2' },
    });
    expect(parser.stdout()).toBe('M2');
  });
});

describe('RpcSessionParser — usage для ростера', () => {
  it('message_update.usage → usage-сигнал (totalTokens→total, cost-объект)', () => {
    const { events, parser } = collect();
    parser.handle({
      type: 'message_update',
      usage: {
        input: 100,
        output: 1,
        cacheRead: 2,
        cacheWrite: 3,
        totalTokens: 106,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
      },
    });
    const usage = events.find(isUsageSignal);
    expect(usage).toEqual({
      type: 'usage',
      usage: { input: 100, output: 1, cacheRead: 2, cacheWrite: 3, total: 106 },
      cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
    });
  });

  it('дедуп по total, числа→0, нечисловой cost → null', () => {
    const { events, parser } = collect();
    const emit = (usage: unknown) => parser.handle({ type: 'message_update', usage });
    emit({ input: 1, totalTokens: 5, cost: 'nope' });
    emit({ input: 2, totalTokens: 5 });
    emit({ input: 'x', output: 2, totalTokens: 7 });
    emit({ input: 3 });
    const usages = events.filter(isUsageSignal);
    expect(usages.map((event) => event.usage.total)).toEqual([5, 7, 3]);
    expect(usages.every((event) => event.cost === null)).toBe(true);
  });

  it('usage.cost.totalFromProvider → fromProvider только при строгом true', () => {
    const { events, parser } = collect();
    const emit = (totalFromProvider: unknown, total: number) =>
      parser.handle({
        type: 'message_update',
        usage: { input: 1, totalTokens: total, cost: { total, totalFromProvider } },
      });
    emit(true, 1);
    emit('true', 2);
    emit(undefined, 3);
    const usages = events.filter(isUsageSignal);
    expect(usages[0].cost?.fromProvider).toBe(true);
    expect(usages[1].cost).not.toHaveProperty('fromProvider');
    expect(usages[2].cost).not.toHaveProperty('fromProvider');
  });
});

describe('RpcSessionParser — stats', () => {
  it('get_session_stats → parser.stats() и onStats', () => {
    const seen: SessionStats[] = [];
    const parser = new RpcSessionParser({ onStats: (stats) => seen.push(stats) });
    parser.handle({
      type: 'response',
      command: 'get_session_stats',
      success: true,
      data: {
        sessionId: 's1',
        userMessages: 2,
        assistantMessages: 2,
        toolCalls: 3,
        toolResults: 3,
        totalMessages: 7,
        tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, total: 18 },
        cost: 0.5,
        contextUsage: { tokens: 100, contextWindow: 1000, percent: 10 },
      },
    });
    expect(parser.stats()?.sessionId).toBe('s1');
    expect(parser.stats()?.tokens.total).toBe(18);
    expect(seen).toEqual([parser.stats()]);
  });

  it('get_state: модель (name) переносится в stats', () => {
    const parser = new RpcSessionParser();
    parser.handle({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' } },
    });
    parser.handle({
      type: 'response',
      command: 'get_session_stats',
      success: true,
      data: { userMessages: 1 },
    });
    expect(parser.stats()?.model).toBe('Claude Sonnet 4');
  });

  it('get_state без name → model = id', () => {
    const parser = new RpcSessionParser();
    parser.handle({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { id: 'llama-3.3-70b' } },
    });
    parser.handle({
      type: 'response',
      command: 'get_session_stats',
      success: true,
      data: {},
    });
    expect(parser.stats()?.model).toBe('llama-3.3-70b');
  });
});

describe('RpcSessionParser — структурный сигнал maxTokens', () => {
  it('stopReason=length → notice с reason=max_tokens', () => {
    const { events, parser } = collect();
    parser.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'length' },
    });
    const notices = events.filter(isNoticeSignal);
    expect(notices).toHaveLength(1);
    expect(notices[0].reason).toBe(SessionNoticeReason.max_tokens);
  });

  it('stopReason=stop не порождает notice', () => {
    const { events, parser } = collect();
    parser.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'stop' },
    });
    expect(events.filter(isNoticeSignal)).toEqual([]);
  });
});

describe('RpcSessionParser — sawAssistantReply', () => {
  it('молчание не считается ответом, сообщение модели — считается', () => {
    const silent = new RpcSessionParser();
    silent.handle({ type: 'error', message: 'no api key' });
    silent.handle({ type: 'agent_settled', aborted: false });
    expect(silent.sawAssistantReply()).toBe(false);

    const byStart = new RpcSessionParser();
    byStart.handle({ type: 'message_start', message: { role: 'assistant' } });
    expect(byStart.sawAssistantReply()).toBe(true);

    const byUpdate = new RpcSessionParser();
    byUpdate.handle({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' },
    });
    expect(byUpdate.sawAssistantReply()).toBe(true);

    const userStart = new RpcSessionParser();
    userStart.handle({ type: 'message_start', message: { role: 'user' } });
    expect(userStart.sawAssistantReply()).toBe(false);
  });
});

describe('RpcSessionParser — answer_model', () => {
  const answerEnd = (parser: RpcSessionParser, fields: Record<string, unknown>) =>
    parser.handle({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'stop', ...fields },
    });

  it('message_end с полями модели → одно событие answer_model', () => {
    const { events, parser } = collect();
    answerEnd(parser, {
      model: 'deepseek/deepseek-v3',
      responseModel: 'deepseek-v3-0324',
      thinkingLevel: 'high',
      providerThinkingLevel: 'high',
    });
    const answer = events.find((event) => event.type === 'answer_model');
    expect(answer).toEqual({
      type: 'answer_model',
      model: 'deepseek/deepseek-v3',
      responseModel: 'deepseek-v3-0324',
      thinkingLevel: 'high',
      providerThinkingLevel: 'high',
    });
  });

  it('второй идентичный message_end → события нет', () => {
    const { events, parser } = collect();
    const fields = { model: 'm', responseModel: 'r', thinkingLevel: 'low', providerThinkingLevel: 'low' };
    answerEnd(parser, fields);
    answerEnd(parser, fields);
    expect(events.filter((event) => event.type === 'answer_model')).toHaveLength(1);
  });

  it('message_end без полей модели → события нет', () => {
    const { events, parser } = collect();
    answerEnd(parser, { content: [] });
    answerEnd(parser, { model: 42, responseModel: '', thinkingLevel: null });
    expect(events.filter((event) => event.type === 'answer_model')).toEqual([]);
  });
});

describe('RpcSessionParser — question_answered', () => {
  it('recordQuestionAnswered эмитит question_answered', () => {
    const { events, parser } = collect();
    parser.recordQuestionAnswered('q1', 'ответ');
    expect(events).toEqual([
      { type: 'question_answered', questionId: 'q1', answer: 'ответ' },
    ]);
  });
});

describe('RpcSessionParser — скорость генерации (speed)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const usage = (parser: RpcSessionParser, output: number, total: number): void => {
    parser.handle({ type: 'message_update', usage: { output, totalTokens: total } });
  };

  it('usage после 1s несёт speed: мгновенная (Δ) и средняя (wall-clock)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { events, parser } = collect();
    usage(parser, 10, 10);
    vi.advanceTimersByTime(1000);
    usage(parser, 30, 40);
    const last = events.filter(isUsageSignal).at(-1);
    expect(last?.speed).toEqual({ tokensPerSecond: 20, avgTokensPerSecond: 30 });
  });

  it('speed отсутствует до порога: elapsed < 1s или output = 0', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { events, parser } = collect();
    usage(parser, 0, 5);
    vi.advanceTimersByTime(500);
    usage(parser, 10, 15);
    const usages = events.filter(isUsageSignal);
    expect(usages[0]).not.toHaveProperty('speed');
    expect(usages[1]).not.toHaveProperty('speed');
  });

  it('stats-событие несёт avgTokensPerSecond по wall-clock сессии', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const parser = new RpcSessionParser();
    usage(parser, 10, 10);
    vi.advanceTimersByTime(2000);
    parser.handle({
      type: 'response',
      command: 'get_session_stats',
      success: true,
      data: { tokens: { output: 50 } },
    });
    expect(parser.stats()?.avgTokensPerSecond).toBe(25);
  });

  it('stats без старта сессии не несёт avgTokensPerSecond', () => {
    const parser = new RpcSessionParser();
    parser.handle({
      type: 'response',
      command: 'get_session_stats',
      success: true,
      data: { tokens: { output: 50 } },
    });
    expect(parser.stats()).not.toHaveProperty('avgTokensPerSecond');
  });
});
