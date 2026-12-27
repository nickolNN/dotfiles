import {
  CompactionReason,
  DelegatedChildStatus,
  DelegationMode,
  RetryKind,
  SessionNoticeLevel,
  SummarizationRetrySource,
} from '@issue-resolver/shared';
import type {
  DelegationProgress,
  PiSessionFileEntry,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from '@issue-resolver/shared';
import { isRecord } from '../../api/guards';
import type {
  AnalyzedEvents,
  QuestionEvent,
  SessionInfo,
  SessionSources,
  SessionViewItem,
  ToolResultInfo,
} from './types';

const DELEGATION_CHILD_LIMIT = 8;
const DELEGATION_TASK_CHARS = 90;
const DELEGATION_TEXT_CHARS = 160;
const DELEGATION_STATUSES = Object.values(DelegatedChildStatus);
const DELEGATION_MODES = Object.values(DelegationMode);
const COMPACTION_REASONS = Object.values(CompactionReason);
const QUESTION_METHODS = ['select', 'confirm', 'input', 'editor'] as const;

type Wire = Record<string, unknown>;
type PartialBlock = TextContent | ThinkingContent | ToolCall;

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function usageOf(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const cost = isRecord(value.cost) ? value.cost : {};
  return {
    input: num(value.input),
    output: num(value.output),
    cacheRead: num(value.cacheRead),
    cacheWrite: num(value.cacheWrite),
    totalTokens: num(value.totalTokens),
    cost: {
      input: num(cost.input),
      output: num(cost.output),
      cacheRead: num(cost.cacheRead),
      cacheWrite: num(cost.cacheWrite),
      total: num(cost.total),
    },
  };
}

export function piToolResultText(result: unknown): string {
  if (!isRecord(result)) return '';
  const content = result.content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) =>
        isRecord(part) && typeof part.text === 'string' ? part.text : '',
      )
      .join('');
    if (text.length > 0) return text;
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return '';
}

function flat(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function head(value: unknown, limit: number): string {
  const text = flat(value);
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

function tail(value: unknown, limit: number): string {
  const text = flat(value);
  return text.length <= limit ? text : `…${text.slice(-(limit - 1))}`;
}

function lastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!isRecord(message) || message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') {
      const text = tail(content, DELEGATION_TEXT_CHARS);
      if (text.length > 0) return text;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const part = content[j];
      if (!isRecord(part) || part.type !== 'text') continue;
      const text = tail(part.text, DELEGATION_TEXT_CHARS);
      if (text.length > 0) return text;
    }
  }
  return '';
}

function delegatedChild(value: unknown): DelegationProgress['children'][number] | null {
  if (!isRecord(value)) return null;
  const agent = flat(value.agent);
  if (agent.length === 0) return null;
  const status = DELEGATION_STATUSES.find(
    (candidate) => candidate === value.status,
  );
  if (!status) return null;
  const usage = isRecord(value.usage) ? value.usage : {};
  const model = flat(value.model);
  return {
    agent,
    status,
    turns: num(usage.turns),
    outputTokens: num(usage.output),
    contextTokens: num(usage.contextTokens),
    model: model.length > 0 ? model : null,
    task: head(value.task, DELEGATION_TASK_CHARS),
    lastText: lastAssistantText(value.messages),
  };
}

export function subagentDelegation(result: unknown): DelegationProgress | null {
  if (!isRecord(result)) return null;
  const details = isRecord(result.details) ? result.details : null;
  const raw = details?.results;
  if (!Array.isArray(raw)) return null;
  const children = raw
    .slice(0, DELEGATION_CHILD_LIMIT)
    .map(delegatedChild)
    .filter((child): child is DelegationProgress['children'][number] => child !== null);
  const mode = DELEGATION_MODES.find((candidate) => candidate === details?.mode);
  return { mode: mode ?? null, children, dropped: raw.length - children.length };
}

export function piQuestionOf(event: unknown): QuestionEvent | null {
  if (!isRecord(event) || event.type !== 'extension_ui_request') return null;
  const method = QUESTION_METHODS.find((candidate) => candidate === event.method);
  if (!method || typeof event.id !== 'string' || typeof event.title !== 'string') {
    return null;
  }
  const question: QuestionEvent = {
    type: 'question',
    id: event.id,
    method,
    title: event.title,
  };
  if (typeof event.message === 'string') question.message = event.message;
  if (Array.isArray(event.options)) {
    question.options = event.options.filter(
      (option): option is string => typeof option === 'string',
    );
  }
  if (typeof event.placeholder === 'string') question.placeholder = event.placeholder;
  if (typeof event.prefill === 'string') question.prefill = event.prefill;
  return question;
}

function compactionReason(value: unknown): CompactionReason {
  return (
    COMPACTION_REASONS.find((candidate) => candidate === value) ??
    CompactionReason.threshold
  );
}

function extensionErrorText(event: Wire): string {
  const error =
    typeof event.error === 'string' && event.error.length > 0
      ? event.error
      : 'unknown error';
  const origin = [
    typeof event.extensionPath === 'string' && event.extensionPath.length > 0
      ? (event.extensionPath.split(/[\\/]/).pop() ?? '')
      : '',
    typeof event.event === 'string' && event.event.length > 0 ? event.event : '',
  ].filter((part) => part.length > 0);
  return origin.length === 0 ? error : `${origin.join(' in ')}: ${error}`;
}

function errorMessageOf(event: Wire): string {
  for (const key of ['message', 'error', 'reason', 'detail']) {
    const value = event[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return 'pi reported an error';
}

function answerModelOf(message: Wire): SessionViewItem {
  return {
    type: 'answer_model',
    model: stringOrNull(message.model),
    responseModel: stringOrNull(message.responseModel),
    thinkingLevel: stringOrNull(message.thinkingLevel),
    providerThinkingLevel: stringOrNull(message.providerThinkingLevel),
  };
}

function carriesOnlyRetryOrigin(
  event: Extract<SessionViewItem, { type: 'retry_start' }>,
): boolean {
  return (
    event.attempt === null &&
    event.maxAttempts === null &&
    event.delayMs === null &&
    event.errorMessage === null
  );
}

interface FoldState {
  visible: SessionViewItem[];
  partialByCallId: Map<string, string>;
  delegationByCallId: Map<string, DelegationProgress>;
  resultByCallId: Map<string, ToolResultInfo>;
  answersByQuestionId: Map<string, string>;
  bashParts: string[];
  statuses: Map<string, string>;
  widgetsAbove: Map<string, string[]>;
  widgetsBelow: Map<string, string[]>;
  openRetryIndex: Map<string, number>;
  seenMessageTs: Set<number>;
  seenToolCallIds: Set<string>;
  seenResultCallIds: Set<string>;
  sessionName: string | null;
  thinkingLevel: string | null;
  queue: SessionInfo['queue'];
  title: string | null;
  editorText: string | null;
  liveThinking: string | null;
  liveText: string | null;
  lastUsage: Usage | null;
  lastModel: string | null;
  partial: PartialBlock[] | null;
  partialArgs: Map<number, string>;
  skippingMessage: boolean;
}

function newState(): FoldState {
  return {
    visible: [],
    partialByCallId: new Map(),
    delegationByCallId: new Map(),
    resultByCallId: new Map(),
    answersByQuestionId: new Map(),
    bashParts: [],
    statuses: new Map(),
    widgetsAbove: new Map(),
    widgetsBelow: new Map(),
    openRetryIndex: new Map(),
    seenMessageTs: new Set(),
    seenToolCallIds: new Set(),
    seenResultCallIds: new Set(),
    sessionName: null,
    thinkingLevel: null,
    queue: null,
    title: null,
    editorText: null,
    liveThinking: null,
    liveText: null,
    lastUsage: null,
    lastModel: null,
    partial: null,
    partialArgs: new Map(),
    skippingMessage: false,
  };
}

function pushAssistantBlocks(state: FoldState, message: Wire): void {
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      if (block.thinking.length > 0) {
        state.visible.push({ type: 'thinking', thinking: block.thinking });
      }
    } else if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.length > 0) {
        state.visible.push({ type: 'text', text: block.text });
      }
    } else if (block.type === 'toolCall' && typeof block.id === 'string') {
      if (state.seenToolCallIds.has(block.id)) continue;
      state.seenToolCallIds.add(block.id);
      state.visible.push({
        type: 'tool_use',
        toolCallId: block.id,
        toolName: stringOrNull(block.name) ?? '',
        args: block.arguments,
      });
    }
  }
  state.visible.push(answerModelOf(message));
}

function noteAssistantUsage(state: FoldState, message: Wire): void {
  const usage = usageOf(message.usage);
  if (usage) state.lastUsage = usage;
  state.lastModel =
    stringOrNull(message.responseModel) ??
    stringOrNull(message.model) ??
    state.lastModel;
}

function applyToolResult(
  state: FoldState,
  toolCallId: string,
  toolName: string,
  isError: boolean,
  durationMs: number | null,
  resultText: string,
): void {
  state.resultByCallId.set(toolCallId, { isError, durationMs });
  if (toolName === 'round') {
    state.answersByQuestionId.set(toolCallId, resultText);
  }
  if (state.seenResultCallIds.has(toolCallId)) return;
  state.seenResultCallIds.add(toolCallId);
  state.visible.push({
    type: 'tool_result',
    toolCallId,
    toolName,
    isError,
    durationMs,
    resultText,
  });
}

function applyEntry(state: FoldState, entry: Wire): void {
  if (entry.type === 'message') {
    const message = entry.message;
    if (!isRecord(message)) return;
    const role = message.role;
    if (role === 'assistant') {
      const ts = numberOrNull(message.timestamp);
      if (ts !== null) state.seenMessageTs.add(ts);
      pushAssistantBlocks(state, message);
      noteAssistantUsage(state, message);
      return;
    }
    if (role === 'toolResult') {
      const details = isRecord(message.details) ? message.details : {};
      applyToolResult(
        state,
        stringOrNull(message.toolCallId) ?? '',
        stringOrNull(message.toolName) ?? '',
        message.isError === true,
        numberOrNull(details.durationMs),
        piToolResultText(message),
      );
      return;
    }
    if (role === 'user') {
      const ts = numberOrNull(message.timestamp);
      if (ts !== null) state.seenMessageTs.add(ts);
      return;
    }
    if (role === 'bashExecution') {
      const command = stringOrNull(message.command) ?? '';
      const output = stringOrNull(message.output) ?? '';
      state.bashParts.push(`$ ${command}\n${output}`);
      return;
    }
    if (role === 'custom' && message.display === true) {
      const text =
        typeof message.content === 'string'
          ? message.content
          : piToolResultText({ content: message.content });
      if (text.length > 0) state.visible.push({ type: 'text', text });
    }
    return;
  }
  if (entry.type === 'compaction') {
    state.visible.push({
      type: 'compaction_end',
      reason: CompactionReason.threshold,
      summary: stringOrNull(entry.summary),
      aborted: false,
      willRetry: false,
      errorMessage: null,
      tokensBefore: numberOrNull(entry.tokensBefore),
      estimatedTokensAfter: null,
    });
    return;
  }
  if (entry.type === 'session_info') {
    state.sessionName = stringOrNull(entry.name);
    return;
  }
  if (entry.type === 'thinking_level_change') {
    state.thinkingLevel = stringOrNull(entry.thinkingLevel);
    return;
  }
  if (entry.type === 'model_change') {
    state.lastModel = stringOrNull(entry.modelId) ?? state.lastModel;
  }
}

function ensureBlock(
  state: FoldState,
  contentIndex: number,
  kind: 'text' | 'thinking',
): void {
  const partial = state.partial;
  if (!partial) return;
  while (partial.length <= contentIndex) {
    partial.push(
      kind === 'text'
        ? { type: 'text', text: '' }
        : { type: 'thinking', thinking: '' },
    );
  }
  const block = partial[contentIndex];
  if (block.type !== kind) {
    partial[contentIndex] =
      kind === 'text'
        ? { type: 'text', text: '' }
        : { type: 'thinking', thinking: '' };
  }
}

function applyMessageUpdate(state: FoldState, event: Wire): void {
  const usage = usageOf(event.usage);
  if (usage) state.lastUsage = usage;
  const delta = event.assistantMessageEvent;
  if (!isRecord(delta) || !state.partial) return;
  const contentIndex =
    typeof delta.contentIndex === 'number' ? delta.contentIndex : 0;
  const partial = state.partial;
  if (delta.type === 'text_start') {
    ensureBlock(state, contentIndex, 'text');
    return;
  }
  if (delta.type === 'text_delta') {
    ensureBlock(state, contentIndex, 'text');
    const block = partial[contentIndex];
    if (block.type === 'text' && typeof delta.delta === 'string') {
      block.text += delta.delta;
      state.liveText = block.text;
    }
    return;
  }
  if (delta.type === 'text_end') {
    ensureBlock(state, contentIndex, 'text');
    const block = partial[contentIndex];
    if (block.type === 'text' && typeof delta.content === 'string') {
      block.text = delta.content;
    }
    return;
  }
  if (delta.type === 'thinking_start') {
    ensureBlock(state, contentIndex, 'thinking');
    return;
  }
  if (delta.type === 'thinking_delta') {
    ensureBlock(state, contentIndex, 'thinking');
    const block = partial[contentIndex];
    if (block.type === 'thinking' && typeof delta.delta === 'string') {
      block.thinking += delta.delta;
      state.liveThinking = block.thinking;
    }
    return;
  }
  if (delta.type === 'thinking_end') {
    ensureBlock(state, contentIndex, 'thinking');
    const block = partial[contentIndex];
    if (block.type === 'thinking' && typeof delta.content === 'string') {
      block.thinking = delta.content;
    }
    return;
  }
  if (delta.type === 'toolcall_start') {
    while (partial.length <= contentIndex) {
      partial.push({ type: 'text', text: '' });
    }
    partial[contentIndex] = {
      type: 'toolCall',
      id: stringOrNull(delta.id) ?? '',
      name: stringOrNull(delta.toolName) ?? '',
      arguments: {},
    };
    state.partialArgs.set(contentIndex, '');
    return;
  }
  if (delta.type === 'toolcall_delta') {
    if (typeof delta.delta === 'string') {
      const buffered = state.partialArgs.get(contentIndex) ?? '';
      state.partialArgs.set(contentIndex, buffered + delta.delta);
    }
    return;
  }
  if (delta.type === 'toolcall_end' && isRecord(delta.toolCall)) {
    while (partial.length <= contentIndex) {
      partial.push({ type: 'text', text: '' });
    }
    partial[contentIndex] = {
      type: 'toolCall',
      id: stringOrNull(delta.toolCall.id) ?? '',
      name: stringOrNull(delta.toolCall.name) ?? '',
      arguments: isRecord(delta.toolCall.arguments) ? delta.toolCall.arguments : {},
    };
  }
}

function pushRetryStart(
  state: FoldState,
  item: Extract<SessionViewItem, { type: 'retry_start' }>,
): void {
  const index = state.openRetryIndex.get(item.kind);
  const open = index === undefined ? undefined : state.visible[index];
  if (
    index !== undefined &&
    open?.type === 'retry_start' &&
    carriesOnlyRetryOrigin(item)
  ) {
    state.visible[index] = {
      ...open,
      source: item.source ?? open.source,
      reason: item.reason ?? open.reason,
    };
    return;
  }
  state.openRetryIndex.set(item.kind, state.visible.length);
  state.visible.push(item);
}

function applyUiRequest(state: FoldState, event: Wire): void {
  const question = piQuestionOf(event);
  if (question) {
    state.visible.push(question);
    return;
  }
  if (event.method === 'notify') {
    const level =
      event.notifyType === SessionNoticeLevel.warning ||
      event.notifyType === SessionNoticeLevel.error
        ? event.notifyType
        : SessionNoticeLevel.info;
    state.visible.push({
      type: 'notice',
      level,
      message: stringOrNull(event.message) ?? '',
    });
    return;
  }
  if (event.method === 'setStatus') {
    const key = stringOrNull(event.statusKey);
    if (key === null) return;
    if (typeof event.statusText === 'string') {
      state.statuses.set(key, event.statusText);
    } else {
      state.statuses.delete(key);
    }
    return;
  }
  if (event.method === 'setWidget') {
    const key = stringOrNull(event.widgetKey);
    if (key === null) return;
    const target =
      event.widgetPlacement === 'aboveEditor'
        ? state.widgetsAbove
        : state.widgetsBelow;
    if (Array.isArray(event.widgetLines)) {
      target.set(
        key,
        event.widgetLines.filter(
          (line): line is string => typeof line === 'string',
        ),
      );
    } else {
      target.delete(key);
    }
    return;
  }
  if (event.method === 'setTitle') {
    state.title = stringOrNull(event.title);
    return;
  }
  if (event.method === 'set_editor_text') {
    state.editorText = stringOrNull(event.text);
  }
}

function applyLive(state: FoldState, event: Wire): void {
  const type = event.type;
  if (type === 'message_start') {
    const message = event.message;
    if (!isRecord(message) || message.role !== 'assistant') return;
    const ts = numberOrNull(message.timestamp);
    if (ts !== null && state.seenMessageTs.has(ts)) {
      state.skippingMessage = true;
      state.partial = null;
      return;
    }
    state.skippingMessage = false;
    state.partial = [];
    state.partialArgs.clear();
    state.liveText = null;
    state.liveThinking = null;
    return;
  }
  if (type === 'message_update') {
    if (!state.skippingMessage) applyMessageUpdate(state, event);
    return;
  }
  if (type === 'message_end') {
    const message = event.message;
    if (!isRecord(message)) return;
    if (message.role === 'user') {
      const ts = numberOrNull(message.timestamp);
      if (ts !== null) state.seenMessageTs.add(ts);
      return;
    }
    if (message.role !== 'assistant') return;
    state.partial = null;
    state.skippingMessage = false;
    state.liveText = null;
    state.liveThinking = null;
    const ts = numberOrNull(message.timestamp);
    if (ts !== null && state.seenMessageTs.has(ts)) return;
    if (ts !== null) state.seenMessageTs.add(ts);
    pushAssistantBlocks(state, message);
    noteAssistantUsage(state, message);
    return;
  }
  if (type === 'tool_execution_start') {
    const toolCallId = stringOrNull(event.toolCallId) ?? '';
    if (state.seenToolCallIds.has(toolCallId)) return;
    state.seenToolCallIds.add(toolCallId);
    state.visible.push({
      type: 'tool_use',
      toolCallId,
      toolName: stringOrNull(event.toolName) ?? '',
      args: event.args ?? null,
    });
    return;
  }
  if (type === 'tool_execution_update') {
    const toolCallId = stringOrNull(event.toolCallId) ?? '';
    state.partialByCallId.set(toolCallId, piToolResultText(event.partialResult));
    if (event.toolName === 'subagent') {
      const delegation = subagentDelegation(event.partialResult);
      if (delegation) state.delegationByCallId.set(toolCallId, delegation);
    }
    return;
  }
  if (type === 'tool_execution_end') {
    applyToolResult(
      state,
      stringOrNull(event.toolCallId) ?? '',
      stringOrNull(event.toolName) ?? '',
      event.isError === true,
      numberOrNull(event.durationMs),
      piToolResultText(event.result),
    );
    return;
  }
  if (type === 'turn_end') {
    if (!Array.isArray(event.toolResults)) return;
    for (const result of event.toolResults) {
      if (!isRecord(result)) continue;
      const details = isRecord(result.details) ? result.details : {};
      applyToolResult(
        state,
        stringOrNull(result.toolCallId) ?? '',
        stringOrNull(result.toolName) ?? '',
        result.isError === true,
        numberOrNull(details.durationMs),
        piToolResultText(result),
      );
    }
    return;
  }
  if (type === 'compaction_start') {
    state.visible.push({
      type: 'compaction_start',
      reason: compactionReason(event.reason),
    });
    return;
  }
  if (type === 'compaction_end') {
    const result = isRecord(event.result) ? event.result : {};
    state.visible.push({
      type: 'compaction_end',
      reason: compactionReason(event.reason),
      summary: stringOrNull(result.summary),
      aborted: event.aborted === true,
      willRetry: event.willRetry === true,
      errorMessage: stringOrNull(event.errorMessage),
      tokensBefore: numberOrNull(result.tokensBefore),
      estimatedTokensAfter: numberOrNull(result.estimatedTokensAfter),
    });
    return;
  }
  if (type === 'auto_retry_start') {
    pushRetryStart(state, {
      type: 'retry_start',
      kind: RetryKind.auto,
      attempt: numberOrNull(event.attempt),
      maxAttempts: numberOrNull(event.maxAttempts),
      delayMs: numberOrNull(event.delayMs),
      errorMessage: stringOrNull(event.errorMessage),
      source: null,
      reason: null,
    });
    return;
  }
  if (type === 'auto_retry_end') {
    state.openRetryIndex.delete(RetryKind.auto);
    state.visible.push({
      type: 'retry_end',
      kind: RetryKind.auto,
      success: typeof event.success === 'boolean' ? event.success : null,
      attempt: numberOrNull(event.attempt),
      finalError: stringOrNull(event.finalError),
    });
    return;
  }
  if (type === 'summarization_retry_scheduled') {
    pushRetryStart(state, {
      type: 'retry_start',
      kind: RetryKind.summarization,
      attempt: numberOrNull(event.attempt),
      maxAttempts: numberOrNull(event.maxAttempts),
      delayMs: numberOrNull(event.delayMs),
      errorMessage: stringOrNull(event.errorMessage),
      source: null,
      reason: null,
    });
    return;
  }
  if (type === 'summarization_retry_attempt_start') {
    const source =
      event.source === SummarizationRetrySource.branchSummary
        ? SummarizationRetrySource.branchSummary
        : SummarizationRetrySource.compaction;
    pushRetryStart(state, {
      type: 'retry_start',
      kind: RetryKind.summarization,
      attempt: null,
      maxAttempts: null,
      delayMs: null,
      errorMessage: null,
      source,
      reason:
        source === SummarizationRetrySource.compaction
          ? compactionReason(event.reason)
          : null,
    });
    return;
  }
  if (type === 'summarization_retry_finished') {
    state.openRetryIndex.delete(RetryKind.summarization);
    state.visible.push({
      type: 'retry_end',
      kind: RetryKind.summarization,
      success: null,
      attempt: null,
      finalError: null,
    });
    return;
  }
  if (type === 'queue_update') {
    state.queue = {
      steering: Array.isArray(event.steering)
        ? event.steering.filter((item): item is string => typeof item === 'string')
        : [],
      followUp: Array.isArray(event.followUp)
        ? event.followUp.filter((item): item is string => typeof item === 'string')
        : [],
    };
    return;
  }
  if (type === 'thinking_level_changed') {
    state.thinkingLevel = stringOrNull(event.level);
    return;
  }
  if (type === 'session_info_changed') {
    state.sessionName = stringOrNull(event.name);
    return;
  }
  if (type === 'entry_appended') {
    if (isRecord(event.entry)) applyEntry(state, event.entry);
    return;
  }
  if (type === 'extension_ui_request') {
    applyUiRequest(state, event);
    return;
  }
  if (type === 'extension_error') {
    state.visible.push({
      type: 'extension_error',
      message: extensionErrorText(event),
    });
    return;
  }
  if (type === 'bash_execution_update') {
    if (typeof event.delta === 'string') state.bashParts.push(event.delta);
    return;
  }
  if (type === 'question_answered') {
    if (typeof event.questionId === 'string' && typeof event.answer === 'string') {
      state.answersByQuestionId.set(event.questionId, event.answer);
    }
    return;
  }
  if (type === 'error') {
    state.visible.push({
      type: 'notice',
      level: SessionNoticeLevel.error,
      message: errorMessageOf(event),
    });
  }
}

export function interpretSession(sources: SessionSources): AnalyzedEvents {
  const state = newState();
  for (const entry of sources.entries ?? []) {
    if (isRecord(entry)) applyEntry(state, entry);
  }
  for (const event of sources.events ?? []) {
    if (isRecord(event)) applyLive(state, event);
  }
  return {
    visible: state.visible,
    partialByCallId: state.partialByCallId,
    delegationByCallId: state.delegationByCallId,
    resultByCallId: state.resultByCallId,
    answersByQuestionId: state.answersByQuestionId,
    bashText: state.bashParts.length > 0 ? state.bashParts.join('') : null,
    liveThinking: state.liveThinking,
    liveText: state.liveText,
    info: {
      sessionName: state.sessionName,
      thinkingLevel: state.thinkingLevel,
      queue: state.queue,
      statuses: Array.from(state.statuses, ([key, text]) => ({ key, text })),
      widgetsAbove: Array.from(state.widgetsAbove, ([key, lines]) => ({
        key,
        lines,
      })),
      widgetsBelow: Array.from(state.widgetsBelow, ([key, lines]) => ({
        key,
        lines,
      })),
      title: state.title,
      editorText: state.editorText,
    },
  };
}

export interface SessionUsageSnapshot {
  usage: Usage | null;
  model: string | null;
}

export function sessionUsageOf(sources: SessionSources): SessionUsageSnapshot {
  let usage: Usage | null = null;
  let model: string | null = null;
  for (const entry of sources.entries ?? []) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'model_change') {
      model = stringOrNull(entry.modelId) ?? model;
    }
    if (entry.type !== 'message' || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role !== 'assistant') continue;
    const parsed = usageOf(message.usage);
    if (parsed) usage = parsed;
    model =
      stringOrNull(message.responseModel) ?? stringOrNull(message.model) ?? model;
  }
  for (const event of sources.events ?? []) {
    if (!isRecord(event)) continue;
    if (event.type === 'message_update') {
      const parsed = usageOf(event.usage);
      if (parsed) usage = parsed;
    }
    if (event.type === 'message_end' && isRecord(event.message)) {
      const message = event.message;
      if (message.role !== 'assistant') continue;
      const parsed = usageOf(message.usage);
      if (parsed) usage = parsed;
      model =
        stringOrNull(message.responseModel) ??
        stringOrNull(message.model) ??
        model;
    }
  }
  return { usage, model };
}

export function splitTurnsByUser(
  entries: readonly PiSessionFileEntry[],
): PiSessionFileEntry[][] {
  const turns: PiSessionFileEntry[][] = [];
  let current: PiSessionFileEntry[] = [];
  let started = false;
  for (const entry of entries) {
    const isUser =
      isRecord(entry) &&
      entry.type === 'message' &&
      isRecord(entry.message) &&
      entry.message.role === 'user';
    if (isUser && started) {
      turns.push(current);
      current = [];
    }
    if (isUser) started = true;
    current.push(entry);
  }
  if (current.length > 0) turns.push(current);
  return turns;
}
