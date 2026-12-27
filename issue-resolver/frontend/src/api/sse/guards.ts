import { CompactionReason } from '@issue-resolver/shared';
import type { PiLiveEvent, SessionStats } from '@issue-resolver/shared';
import {
  isArrayWhere,
  isBoolean,
  isNumber,
  isOneOf,
  isRecord,
  isString,
} from '../guards';

type EventGuard = (event: Record<string, unknown>) => boolean;

const COMPACTION_REASONS = Object.values(CompactionReason);
const STATS_COUNT_KEYS = [
  'userMessages',
  'assistantMessages',
  'toolCalls',
  'toolResults',
  'totalMessages',
] as const;
const USAGE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const;

function isNumberMap(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && keys.every((key) => isNumber(value[key]));
}

function isContextUsage(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.tokens === null || isNumber(value.tokens)) &&
    isNumber(value.contextWindow) &&
    (value.percent === null || isNumber(value.percent))
  );
}

export function isSessionStats(value: unknown): value is SessionStats {
  if (!isRecord(value)) return false;
  if (!STATS_COUNT_KEYS.every((key) => isNumber(value[key]))) return false;
  if (!isNumberMap(value.tokens, USAGE_KEYS)) return false;
  if (value.cost !== null && !isNumber(value.cost)) return false;
  return value.contextUsage === null || isContextUsage(value.contextUsage);
}

const PI_EVENT_GUARDS: Record<string, EventGuard> = {
  message_start: (event) => isRecord(event.message),
  message_update: (event) => isRecord(event.assistantMessageEvent),
  message_end: (event) => isRecord(event.message),
  turn_start: () => true,
  turn_end: (event) => isRecord(event.message),
  agent_start: () => true,
  agent_end: (event) => Array.isArray(event.messages),
  agent_settled: (event) => isBoolean(event.aborted),
  tool_execution_start: (event) =>
    isString(event.toolCallId) && isString(event.toolName),
  tool_execution_update: (event) =>
    isString(event.toolCallId) && isString(event.toolName),
  tool_execution_end: (event) =>
    isString(event.toolCallId) &&
    isString(event.toolName) &&
    isBoolean(event.isError),
  compaction_start: (event) => isOneOf(COMPACTION_REASONS, event.reason),
  compaction_end: (event) =>
    isOneOf(COMPACTION_REASONS, event.reason) &&
    isBoolean(event.aborted) &&
    isBoolean(event.willRetry),
  auto_retry_start: (event) =>
    isNumber(event.attempt) && isNumber(event.maxAttempts),
  auto_retry_end: (event) => isBoolean(event.success),
  summarization_retry_scheduled: (event) =>
    isNumber(event.attempt) && isNumber(event.maxAttempts),
  summarization_retry_attempt_start: (event) => isString(event.source),
  summarization_retry_finished: () => true,
  queue_update: (event) =>
    isArrayWhere(event.steering, isString) &&
    isArrayWhere(event.followUp, isString),
  thinking_level_changed: (event) => isString(event.level),
  session_info_changed: (event) =>
    event.name === undefined || isString(event.name),
  entry_appended: (event) => isRecord(event.entry),
  extension_ui_request: (event) =>
    isString(event.id) && isString(event.method),
  extension_error: (event) => isString(event.error),
  bash_execution_update: (event) => isString(event.delta),
  question_answered: (event) =>
    isString(event.questionId) && isString(event.answer),
  error: () => true,
};

export function isPiLiveEvent(value: unknown): value is PiLiveEvent {
  if (!isRecord(value) || !isString(value.type)) return false;
  const guard = PI_EVENT_GUARDS[value.type];
  return guard ? guard(value) : true;
}

export function parsePiLiveEvent(value: unknown): PiLiveEvent | null {
  return isPiLiveEvent(value) ? value : null;
}
