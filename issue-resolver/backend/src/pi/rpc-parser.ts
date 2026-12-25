import {
  SessionNoticeLevel,
  SessionNoticeReason,
  parseSessionStats,
  type PiLiveEvent,
  type SessionSpeed,
  type SessionStats,
  type SessionUsage,
} from '@issue-resolver/shared';
import { noticeEvent } from './agent-session';
import {
  answerModelOf,
  normalizeCost,
  normalizeUsage,
  type RpcAssistantMessageEvent,
  type RpcEvent,
} from './rpc-events';
import { asRecord } from '../util/records';

export interface RpcParseHandlers {
  onEvent?: (event: PiLiveEvent) => void;
  onStats?: (stats: SessionStats) => void;
}

const SPEED_MIN_ELAPSED_MS = 1000;
const SPEED_MIN_INTERVAL_MS = 250;
const SPEED_SMOOTHING_ALPHA = 0.3;

const MAX_TOKENS_NOTICE =
  'ответ оборван лимитом вывода модели (maxTokens) — ход закончился без tool-call';

export class RpcSessionParser {
  private readonly handler: RpcParseHandlers;
  private readonly textBlocks = new Map<number, string>();
  private readonly textOrder: number[] = [];
  private statsValue: SessionStats | null = null;
  private modelValue: string | null = null;
  private assistantReplySeen = false;
  private lastAnswerModel: string | null = null;
  private lastUsageTotal: number | null = null;
  private sessionStartMs: number | null = null;
  private speedSample: { output: number; tsMs: number } | null = null;
  private smoothedTps: number | null = null;

  constructor(handler: RpcParseHandlers = {}) {
    this.handler = handler;
  }

  stdout(): string {
    return this.textOrder.map((index) => this.textBlocks.get(index) ?? '').join('');
  }

  recordQuestionAnswered(questionId: string, answer: string): void {
    this.emit({ type: 'question_answered', questionId, answer });
  }

  stats(): SessionStats | null {
    return this.statsValue;
  }

  sawAssistantReply(): boolean {
    return this.assistantReplySeen;
  }

  handle(event: RpcEvent): void {
    if (event.command !== undefined) {
      this.handleCommand(event);
      return;
    }

    if (event.type === 'message_start') {
      const role = asRecord(event.message)?.role;
      if (role === undefined || role === 'assistant') {
        this.assistantReplySeen = true;
        this.markSessionStart();
        this.resetText();
      }
      this.passthrough(event);
      return;
    }

    if (event.type === 'message_update') {
      this.assistantReplySeen = true;
      this.handleUsage(event.usage);
      this.handleAssistantText(event.assistantMessageEvent);
      this.passthrough(event);
      return;
    }

    if (event.type === 'message_end') {
      const message = asRecord(event.message);
      if (message?.role === 'assistant') {
        this.assistantReplySeen = true;
        if (message.stopReason === 'length') {
          this.emit(
            noticeEvent(
              SessionNoticeLevel.warning,
              MAX_TOKENS_NOTICE,
              SessionNoticeReason.max_tokens,
            ),
          );
        }
      }
      this.recordAnswerModel(message);
      this.passthrough(event);
      return;
    }

    this.passthrough(event);
  }

  private passthrough(event: RpcEvent): void {
    this.emit(event as PiLiveEvent);
  }

  private emit(event: PiLiveEvent): void {
    this.handler.onEvent?.(event);
  }

  private resetText(): void {
    this.textBlocks.clear();
    this.textOrder.length = 0;
  }

  private handleCommand(event: RpcEvent): void {
    if (event.command === 'get_state') {
      this.captureModel(event.data);
      return;
    }
    if (event.command === 'get_session_stats') {
      const stats = parseSessionStats(event.data, this.modelValue);
      if (stats) {
        const withSpeed = this.withStatsSpeed(stats, Date.now());
        this.statsValue = withSpeed;
        this.emit({ type: 'stats', stats: withSpeed });
        this.handler.onStats?.(withSpeed);
      }
    }
  }

  private captureModel(data: unknown): void {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const model = (data as Record<string, unknown>).model;
    if (!model || typeof model !== 'object' || Array.isArray(model)) return;
    const obj = model as Record<string, unknown>;
    let label: string | null = null;
    if (typeof obj.name === 'string' && obj.name.trim().length > 0) {
      label = obj.name;
    } else if (typeof obj.id === 'string' && obj.id.trim().length > 0) {
      label = obj.id;
    }
    if (label !== null) this.modelValue = label;
  }

  private handleAssistantText(message?: RpcAssistantMessageEvent): void {
    if (!message) return;
    const index =
      typeof message.contentIndex === 'number' ? message.contentIndex : 0;
    if (message.type === 'text_delta') {
      if (typeof message.delta !== 'string' || message.delta.length === 0) return;
      if (!this.textBlocks.has(index)) {
        this.textBlocks.set(index, '');
        this.textOrder.push(index);
      }
      this.textBlocks.set(index, `${this.textBlocks.get(index) ?? ''}${message.delta}`);
      return;
    }
    if (message.type === 'text_end') {
      if (typeof message.content !== 'string') return;
      if (!this.textBlocks.has(index)) this.textOrder.push(index);
      this.textBlocks.set(index, message.content);
    }
  }

  private recordAnswerModel(message: Record<string, unknown> | null): void {
    const answer = answerModelOf(message);
    if (!answer) return;
    const fingerprint = [
      answer.model,
      answer.responseModel,
      answer.thinkingLevel,
      answer.providerThinkingLevel,
    ].join('\u0000');
    if (fingerprint === this.lastAnswerModel) return;
    this.lastAnswerModel = fingerprint;
    this.emit({ type: 'answer_model', ...answer });
  }

  private markSessionStart(now: number = Date.now()): void {
    if (this.sessionStartMs === null) this.sessionStartMs = now;
  }

  private handleUsage(raw: unknown): void {
    const obj = asRecord(raw);
    if (!obj) return;
    const usage = normalizeUsage(obj);
    const now = Date.now();
    this.markSessionStart(now);
    if (this.lastUsageTotal === usage.total) return;
    this.lastUsageTotal = usage.total;
    const speed = this.computeSpeed(usage, now);
    this.emit({
      type: 'usage',
      usage,
      cost: normalizeCost(obj.cost),
      ...(speed ? { speed } : {}),
    });
  }

  private computeSpeed(usage: SessionUsage, now: number): SessionSpeed | null {
    if (this.sessionStartMs === null) return null;

    const sample = this.speedSample;
    if (sample === null) {
      this.speedSample = { output: usage.output, tsMs: now };
    } else if (
      usage.output > sample.output &&
      now - sample.tsMs >= SPEED_MIN_INTERVAL_MS
    ) {
      const deltaSec = (now - sample.tsMs) / 1000;
      const tps = (usage.output - sample.output) / deltaSec;
      this.smoothedTps =
        this.smoothedTps === null
          ? tps
          : this.smoothedTps +
            SPEED_SMOOTHING_ALPHA * (tps - this.smoothedTps);
      this.speedSample = { output: usage.output, tsMs: now };
    }

    const elapsedMs = now - this.sessionStartMs;
    if (elapsedMs < SPEED_MIN_ELAPSED_MS || usage.output <= 0) return null;
    const avg = usage.output / (elapsedMs / 1000);
    return { tokensPerSecond: this.smoothedTps ?? avg, avgTokensPerSecond: avg };
  }

  private withStatsSpeed(stats: SessionStats, now: number): SessionStats {
    if (this.sessionStartMs === null) return stats;
    const elapsedMs = now - this.sessionStartMs;
    if (elapsedMs < SPEED_MIN_ELAPSED_MS || stats.tokens.output <= 0) {
      return stats;
    }
    return {
      ...stats,
      avgTokensPerSecond: stats.tokens.output / (elapsedMs / 1000),
    };
  }
}
