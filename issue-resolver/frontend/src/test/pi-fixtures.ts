import type {
  AssistantMessage,
  PiLiveEvent,
  PiSessionFileEntry,
  SessionMessageEntry,
  Usage,
} from '@issue-resolver/shared';

export function piUsage(partial: Partial<Usage> = {}): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...partial,
  };
}

let messageSeq = 0;

export function piAssistantMessage(
  content: AssistantMessage['content'],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage {
  messageSeq += 1;
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'provider1',
    model: '',
    usage: piUsage(),
    stopReason: 'stop',
    timestamp: 1733234402000 + messageSeq,
    ...extra,
  };
}

export function piText(text: string, extra: Partial<AssistantMessage> = {}): PiLiveEvent {
  return {
    type: 'message_end',
    message: piAssistantMessage([{ type: 'text', text }], extra),
  };
}

export function piThinking(thinking: string): PiLiveEvent {
  return {
    type: 'message_end',
    message: piAssistantMessage([{ type: 'thinking', thinking }]),
  };
}

export function piTextDelta(delta: string, contentIndex = 0): PiLiveEvent {
  return {
    type: 'message_update',
    usage: piUsage(),
    assistantMessageEvent: { type: 'text_delta', contentIndex, delta },
  };
}

export function piThinkingDelta(delta: string, contentIndex = 0): PiLiveEvent {
  return {
    type: 'message_update',
    usage: piUsage(),
    assistantMessageEvent: { type: 'thinking_delta', contentIndex, delta },
  };
}

export function piMessageStart(): PiLiveEvent {
  return {
    type: 'message_start',
    message: piAssistantMessage([], { stopReason: 'pending' }),
  };
}

export function piToolUse(
  toolCallId: string,
  toolName: string,
  args: unknown = {},
): PiLiveEvent {
  return { type: 'tool_execution_start', toolCallId, toolName, args };
}

export function piToolUpdate(
  toolCallId: string,
  toolName: string,
  partialText: string,
  details?: unknown,
): PiLiveEvent {
  return {
    type: 'tool_execution_update',
    toolCallId,
    toolName,
    args: {},
    partialResult: {
      content: [{ type: 'text', text: partialText }],
      ...(details === undefined ? {} : { details }),
    },
  };
}

export function piToolResult(
  toolCallId: string,
  toolName: string,
  resultText: string,
  isError = false,
  durationMs: number | null = null,
): PiLiveEvent {
  return {
    type: 'tool_execution_end',
    toolCallId,
    toolName,
    result: { content: [{ type: 'text', text: resultText }] },
    isError,
    ...(durationMs === null ? {} : { durationMs }),
  };
}

export function piQuestion(
  id: string,
  method: 'select' | 'confirm' | 'input' | 'editor',
  title: string,
  extra: Record<string, unknown> = {},
): PiLiveEvent {
  return { type: 'extension_ui_request', id, method, title, ...extra };
}

export function piNotice(message: string, notifyType = 'info'): PiLiveEvent {
  return { type: 'extension_ui_request', id: `n-${message}`, method: 'notify', message, notifyType };
}

export function piStatus(key: string, text: string | undefined): PiLiveEvent {
  return { type: 'extension_ui_request', id: `s-${key}`, method: 'setStatus', statusKey: key, statusText: text };
}

export function piQueue(steering: string[], followUp: string[]): PiLiveEvent {
  return { type: 'queue_update', steering, followUp };
}

export function piCompactionStart(reason = 'threshold'): PiLiveEvent {
  return { type: 'compaction_start', reason };
}

export function piCompactionEnd(
  summary: string | null,
  extra: Record<string, unknown> = {},
): PiLiveEvent {
  return {
    type: 'compaction_end',
    reason: 'threshold',
    aborted: false,
    willRetry: false,
    ...(summary === null
      ? {}
      : { result: { summary, firstKeptEntryId: 'x', tokensBefore: 1000, estimatedTokensAfter: 200 } }),
    ...extra,
  };
}

export function piRetryStart(extra: Record<string, unknown> = {}): PiLiveEvent {
  return { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 500, errorMessage: '529 overloaded', ...extra };
}

export function piRetryEnd(success = true, extra: Record<string, unknown> = {}): PiLiveEvent {
  return { type: 'auto_retry_end', success, attempt: 2, ...extra };
}

export function piBash(delta: string): PiLiveEvent {
  return { type: 'bash_execution_update', delta };
}

export function piExtensionError(error: string): PiLiveEvent {
  return { type: 'extension_error', extensionPath: '/ext.ts', event: 'tool_call', error };
}

export function piAnswerModel(extra: Partial<AssistantMessage> = {}): PiLiveEvent {
  return { type: 'message_end', message: piAssistantMessage([], extra) };
}

let entrySeq = 0;

export function piEntry(message: AssistantMessage | Record<string, unknown>): SessionMessageEntry {
  entrySeq += 1;
  const id = `e${entrySeq.toString(16).padStart(8, '0')}`;
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-12-17T15:00:00.000Z',
    message,
  } as SessionMessageEntry;
}

export function piEntryText(text: string): SessionMessageEntry {
  return piEntry(piAssistantMessage([{ type: 'text', text }]));
}

export function piEntryUser(text: string): PiSessionFileEntry {
  return piEntry({ role: 'user', content: text, timestamp: 1733234401000 });
}

export function piEntryToolResult(
  toolCallId: string,
  toolName: string,
  resultText: string,
  isError = false,
): SessionMessageEntry {
  return piEntry({
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text: resultText }],
    isError,
    timestamp: 1733234403000,
  });
}

export function ndjsonResponse(
  entries: readonly unknown[],
  source: 'live' | 'archive' = 'live',
): Response {
  const text = entries.map((entry) => JSON.stringify(entry)).join('\n');
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name === 'x-session-source' ? source : null) },
    body: null,
    text: async () => text,
  } as unknown as Response;
}

export function stepEventEnvelope(
  stepRunId: string,
  event: PiLiveEvent,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'step_event',
    issueId: 'issue-1',
    stepRunId,
    data: JSON.stringify(event),
    ts: '2026-10-09T00:00:00.000Z',
    ...extra,
  };
}
