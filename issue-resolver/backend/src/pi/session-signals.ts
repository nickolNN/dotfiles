import { SessionNoticeLevel } from '@issue-resolver/shared';
import type {
  PiLiveEvent,
  SessionAnswerModelEvent,
  SessionNoticeEvent,
  SessionQuestionAnsweredEvent,
  SessionQuestionEvent,
  SessionStatsEvent,
  SessionUsageEvent,
} from '@issue-resolver/shared';
import { asRecord } from '../util/records';
import { isDialogMethod } from './rpc-events';

export function isUsageSignal(event: PiLiveEvent): event is SessionUsageEvent {
  return event.type === 'usage';
}

export function isStatsSignal(event: PiLiveEvent): event is SessionStatsEvent {
  return event.type === 'stats';
}

export function isNoticeSignal(event: PiLiveEvent): event is SessionNoticeEvent {
  return event.type === 'notice';
}

export function isQuestionSignal(
  event: PiLiveEvent,
): event is SessionQuestionEvent {
  return event.type === 'question';
}

export function isQuestionAnsweredSignal(
  event: PiLiveEvent,
): event is SessionQuestionAnsweredEvent {
  return event.type === 'question_answered';
}

export function isAnswerModelSignal(
  event: PiLiveEvent,
): event is SessionAnswerModelEvent {
  return event.type === 'answer_model';
}

export function questionFromUiRequest(
  event: PiLiveEvent,
): SessionQuestionEvent | null {
  if (event.type !== 'extension_ui_request') return null;
  const record = asRecord(event);
  if (!record) return null;
  const method = record.method;
  const id = record.id;
  if (typeof id !== 'string' || !isDialogMethod(method)) return null;
  return {
    type: 'question',
    id,
    method,
    title: typeof record.title === 'string' ? record.title : '',
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(Array.isArray(record.options)
      ? {
          options: record.options.filter(
            (option): option is string => typeof option === 'string',
          ),
        }
      : {}),
    ...(typeof record.placeholder === 'string'
      ? { placeholder: record.placeholder }
      : {}),
    ...(typeof record.prefill === 'string' ? { prefill: record.prefill } : {}),
  };
}

export function noticeFromUiRequest(
  event: PiLiveEvent,
): SessionNoticeEvent | null {
  if (event.type !== 'extension_ui_request') return null;
  const record = asRecord(event);
  if (!record || record.method !== 'notify') return null;
  const level =
    record.notifyType === SessionNoticeLevel.warning ||
    record.notifyType === SessionNoticeLevel.error
      ? record.notifyType
      : SessionNoticeLevel.info;
  return {
    type: 'notice',
    level,
    message: typeof record.message === 'string' ? record.message : '',
  };
}
