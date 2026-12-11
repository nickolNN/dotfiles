import {
  StepAgentStatus,
  StepReportStatus,
  num,
  CompactionReason,
  DelegatedChildStatus,
  DelegationMode,
  SummarizationRetrySource,
  type DelegatedChildState,
  type DelegationProgress,
  type SessionCost,
  type SessionEvent,
  type SessionQuestion,
  type SessionUsage,
  type StepExecutionResult,
  type StepReport,
} from '@issue-resolver/shared';
import { asRecord } from '../util/records';
import { nonEmptyString } from '../util/scalars';
import type { UiResponsePayload } from './session-registry';
export interface RpcAssistantMessageEvent {
  type?: string;
  contentIndex?: number;
  delta?: unknown;
  content?: unknown;
  id?: unknown;
  toolName?: unknown;
  toolCall?: unknown;
}

export interface RpcEvent {
  type?: string;
  aborted?: boolean;
  assistantMessageEvent?: RpcAssistantMessageEvent;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  partialResult?: unknown;
  isError?: boolean;
  durationMs?: number;
  willRetry?: boolean;
  usage?: unknown;
  command?: string;
  id?: string;
  data?: unknown;
  success?: boolean;
  error?: unknown;
  method?: string;
  title?: string;
  message?: unknown;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  notifyType?: unknown;
  statusKey?: unknown;
  statusText?: unknown;
  widgetKey?: unknown;
  widgetLines?: unknown;
  widgetPlacement?: unknown;
  text?: unknown;
  reason?: unknown;
  errorMessage?: unknown;
  source?: unknown;
  extensionPath?: unknown;
  event?: unknown;
  attempt?: unknown;
  maxAttempts?: unknown;
  delayMs?: unknown;
  finalError?: unknown;
  steering?: unknown;
  followUp?: unknown;
  level?: unknown;
  name?: unknown;
  delta?: unknown;
}

/** The RPC line is untrusted: only `type` is checked here; every other field
 * stays `unknown`-shaped until its consumer narrows it with `typeof`. */
export function isRpcEvent(value: unknown): value is RpcEvent {
  const record = asRecord(value);
  return record !== null && typeof record.type === 'string';
}

export const DIALOG_METHODS: ReadonlySet<string> = new Set<
  SessionQuestion['method']
>(['select', 'confirm', 'input', 'editor']);

export function isDialogMethod(
  value: unknown,
): value is SessionQuestion['method'] {
  return typeof value === 'string' && DIALOG_METHODS.has(value);
}

export const normalizeUsage = (raw: Record<string, unknown>): SessionUsage => {
  const input = num(raw.input);
  const output = num(raw.output);
  const cacheRead = num(raw.cacheRead);
  const cacheWrite = num(raw.cacheWrite);
  const total =
    num(raw.totalTokens) || input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, total };
};

export const normalizeCost = (raw: unknown): SessionCost | null => {
  const obj = asRecord(raw);
  if (!obj) return null;
  return {
    input: num(obj.input),
    output: num(obj.output),
    cacheRead: num(obj.cacheRead),
    cacheWrite: num(obj.cacheWrite),
    total: num(obj.total),
    ...(obj.totalFromProvider === true ? { fromProvider: true } : {}),
  };
};

export type AnswerModelInfo = Omit<
  Extract<SessionEvent, { type: 'answer_model' }>,
  'type'
>;

export const answerModelOf = (
  message: Record<string, unknown> | null,
): AnswerModelInfo | null => {
  const model = nonEmptyString(message?.model);
  const responseModel = nonEmptyString(message?.responseModel);
  const thinkingLevel = nonEmptyString(message?.thinkingLevel);
  const providerThinkingLevel = nonEmptyString(message?.providerThinkingLevel);
  if (
    model === null &&
    responseModel === null &&
    thinkingLevel === null &&
    providerThinkingLevel === null
  ) {
    return null;
  }
  return { model, responseModel, thinkingLevel, providerThinkingLevel };
};

const COMPACTION_REASONS: ReadonlySet<string> = new Set(
  Object.values(CompactionReason),
);

export function isCompactionReason(
  value: unknown,
): value is CompactionReason {
  return typeof value === 'string' && COMPACTION_REASONS.has(value);
}

export const compactionReason = (value: unknown): CompactionReason =>
  isCompactionReason(value) ? value : CompactionReason.manual;

const SUMMARIZATION_SOURCES: ReadonlySet<string> = new Set(
  Object.values(SummarizationRetrySource),
);

export function isSummarizationSource(
  value: unknown,
): value is SummarizationRetrySource {
  return typeof value === 'string' && SUMMARIZATION_SOURCES.has(value);
}

export const questionAnswerText = (payload: UiResponsePayload): string => {
  if (payload.value !== undefined) return payload.value;
  if (payload.confirmed !== undefined) return payload.confirmed ? 'Да' : 'Нет';
  if (payload.cancelled === true) return 'Отменено';
  return '';
};

export const agentStatusFor = (result: StepExecutionResult): StepAgentStatus => {
  if (result.aborted) return StepAgentStatus.aborted;
  return result.exitCode !== 0 ? StepAgentStatus.failed : StepAgentStatus.finished;
};

export const toolResultText = (result: unknown): string => {
  if (result && typeof result === 'object') {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content
        .map((part) =>
          part && typeof part === 'object' &&
          typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : '',
        )
        .join('');
      if (text.length > 0) return text;
    }
    const structured = (result as { structuredContent?: unknown })
      .structuredContent;
    if (structured !== undefined) return JSON.stringify(structured);
  }
  return '';
};

const DELEGATION_STATUSES = Object.values(DelegatedChildStatus);
const DELEGATION_MODES = Object.values(DelegationMode);
const DELEGATION_CHILD_LIMIT = 8;
const DELEGATION_TASK_CHARS = 90;
const DELEGATION_TEXT_CHARS = 160;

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

/** Last thing the child said out loud — its newest assistant text block. */
function lastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = asRecord(messages[i]);
    if (!message || message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') {
      const text = tail(content, DELEGATION_TEXT_CHARS);
      if (text.length > 0) return text;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const part = asRecord(content[j]);
      if (part?.type !== 'text') continue;
      const text = tail(part.text, DELEGATION_TEXT_CHARS);
      if (text.length > 0) return text;
    }
  }
  return '';
}

function delegatedChild(value: unknown): DelegatedChildState | null {
  const child = asRecord(value);
  const agent = child ? nonEmptyString(child.agent) : null;
  if (!child || !agent) return null;
  const status = DELEGATION_STATUSES.find(
    (candidate) => candidate === child.status,
  );
  if (!status) return null;
  const usage = asRecord(child.usage);
  return {
    agent,
    status,
    turns: num(usage?.turns),
    outputTokens: num(usage?.output),
    contextTokens: num(usage?.contextTokens),
    model: nonEmptyString(child.model),
    task: head(child.task, DELEGATION_TASK_CHARS),
    lastText: lastAssistantText(child.messages),
  };
}

/**
 * Live view of a `subagent` call, read out of its partial result. The
 * extension puts each child's whole transcript in `details.results[].messages`;
 * only a one-line tail of it is kept here, so the event stays small.
 */
export function subagentDelegation(result: unknown): DelegationProgress | null {
  const details = asRecord(asRecord(result)?.details);
  const raw = details?.results;
  if (!Array.isArray(raw)) return null;
  const children = raw
    .slice(0, DELEGATION_CHILD_LIMIT)
    .map(delegatedChild)
    .filter((child): child is DelegatedChildState => child !== null);
  const mode = DELEGATION_MODES.find((candidate) => candidate === details?.mode);
  return { mode: mode ?? null, children, dropped: raw.length - children.length };
}

export function errorEventMessage(event: RpcEvent): string {
  const record = asRecord(event);
  const candidates = ['message', 'error', 'reason', 'detail'];
  for (const key of candidates) {
    const value = record?.[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
    if (value instanceof Error) return value.message;
  }
  return 'pi reported an error';
}

export function extensionErrorText(event: RpcEvent): string {
  const error =
    typeof event.error === 'string' && event.error.length > 0
      ? event.error
      : 'unknown error';
  const origin = [
    typeof event.extensionPath === 'string' && event.extensionPath.length > 0
      ? event.extensionPath.split(/[\\/]/).pop() ?? ''
      : '',
    typeof event.event === 'string' && event.event.length > 0 ? event.event : '',
  ].filter((part) => part.length > 0);
  return origin.length === 0 ? error : `${origin.join(' in ')}: ${error}`;
}

export function thinkingContentText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const thinking = (content as { thinking?: unknown }).thinking;
    if (typeof thinking === 'string') return thinking;
  }
  return null;
}

export function resultFor(
  step: StepExecutionResult['step'],
  aborted: boolean,
  stderr: string,
): StepExecutionResult {
  const report: StepReport | null = aborted
    ? { status: StepReportStatus.fail, summary: 'aborted' }
    : null;
  return {
    step,
    exitCode: aborted ? 1 : 0,
    report,
    stdout: '',
    stderr,
    ...(aborted ? { aborted: true } : {}),
  };
}