import { API_BASE, requestJson } from './http';

export interface ManagerChat {
  id: string;
  question: string;
  answer: string | null;
  status: 'running' | 'success' | 'failed';
  ask_run_id: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

export interface ManagerChatResponse {
  chats: ManagerChat[];
  active: boolean;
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

export function getManagerChat(issueId: string): Promise<ManagerChatResponse> {
  return requestJson<ManagerChatResponse>(`${managerUrl(issueId)}/chat`);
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