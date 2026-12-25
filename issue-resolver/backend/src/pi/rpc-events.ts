import {
  StepAgentStatus,
  StepReportStatus,
  num,
  type SessionAnswerModelEvent,
  type SessionCost,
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

export type AnswerModelInfo = Omit<SessionAnswerModelEvent, 'type'>;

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
