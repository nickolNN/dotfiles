import { RunState } from '@issue-resolver/shared';
import {
  isArrayWhere,
  isBoolean,
  isNullableString,
  isOneOf,
  isRecord,
  isString,
} from '../guards';
import { API_BASE, requestJson } from './http';

export interface ManagerChat {
  id: string;
  question: string;
  answer: string | null;
  status: 'running' | 'success' | 'failed';
  ask_run_id: string;
  model: string | null;
  sessionId: string | null;
  created_at: string;
  updated_at: string;
}

export interface ManagerPendingProposal {
  id: string;
  title: string;
  message: string;
}

export interface ManagerChatResponse {
  chats: ManagerChat[];
  active: boolean;
  pending_proposal: ManagerPendingProposal | null;
}

export interface AskManagerResponse {
  ok: boolean;
  askRunId: string;
  chatId: string;
}

export interface ManagerUiResponse {
  ok: boolean;
  responded: boolean;
  iterationId?: string;
}

export interface ManagerUiResponsePayload {
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

const CHAT_STATUSES = [RunState.running, RunState.success, RunState.failed];

function isManagerChat(value: unknown): value is ManagerChat {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.question) &&
    isNullableString(value.answer) &&
    isOneOf(CHAT_STATUSES, value.status) &&
    isString(value.ask_run_id) &&
    isNullableString(value.model) &&
    isNullableString(value.sessionId ?? null) &&
    isString(value.created_at) &&
    isString(value.updated_at)
  );
}

function isChatArray(value: unknown): value is ManagerChat[] {
  return isArrayWhere(value, isManagerChat);
}

function isPendingProposal(value: unknown): value is ManagerPendingProposal {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.title) &&
    isString(value.message)
  );
}

function managerUrl(issueId: string): string {
  return `${API_BASE}/issues/${encodeURIComponent(issueId)}/manager`;
}

export function askManager(
  issueId: string,
  question: string,
  model?: string,
  thinking?: string,
): Promise<AskManagerResponse> {
  return requestJson<AskManagerResponse>(`${managerUrl(issueId)}/ask`, {
    method: 'POST',
    json: {
      question,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    },
  });
}

export async function getManagerChat(
  issueId: string,
): Promise<ManagerChatResponse> {
  const data: unknown = await requestJson<unknown>(
    `${managerUrl(issueId)}/chat`,
  );
  if (!isRecord(data)) {
    throw new Error('Некорректный ответ чата менеджера: ожидался объект');
  }
  if (!isChatArray(data.chats)) {
    throw new Error('Некорректный ответ чата менеджера: поле «chats»');
  }
  if (!isBoolean(data.active)) {
    throw new Error('Некорректный ответ чата менеджера: поле «active»');
  }
  const proposal = data.pending_proposal;
  if (proposal != null && !isPendingProposal(proposal)) {
    throw new Error(
      'Некорректный ответ чата менеджера: поле «pending_proposal»',
    );
  }
  return {
    chats: data.chats.map((chat) => ({
      ...chat,
      sessionId: chat.sessionId ?? null,
    })),
    active: data.active,
    pending_proposal: isPendingProposal(proposal) ? proposal : null,
  };
}

export function sendManagerUiResponse(
  issueId: string,
  payload: ManagerUiResponsePayload,
): Promise<ManagerUiResponse> {
  return requestJson<ManagerUiResponse>(`${managerUrl(issueId)}/ui-response`, {
    method: 'POST',
    json: payload,
  });
}
