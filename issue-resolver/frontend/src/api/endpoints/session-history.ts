import type { PiSessionFileEntry } from '@issue-resolver/shared';
import { isRecord } from '../guards';
import { API_BASE, readErrorMessage } from './http';

export type SessionSource = 'live' | 'archive';

export interface SessionHistory {
  entries: PiSessionFileEntry[];
  source: SessionSource | null;
}

export interface SessionHistoryOptions {
  signal?: AbortSignal;
  onEntry?: (entry: PiSessionFileEntry) => void;
}

function isSessionEntry(value: unknown): value is PiSessionFileEntry {
  return isRecord(value) && typeof value.type === 'string';
}

function readSource(response: Response): SessionSource | null {
  const header = response.headers.get('x-session-source');
  return header === 'live' || header === 'archive' ? header : null;
}

function parseLine(
  line: string,
  entries: PiSessionFileEntry[],
  onEntry?: (entry: PiSessionFileEntry) => void,
): void {
  const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (trimmed.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!isSessionEntry(parsed)) return;
  entries.push(parsed);
  onEntry?.(parsed);
}

export async function fetchSessionHistory(
  path: string,
  options: SessionHistoryOptions = {},
): Promise<SessionHistory> {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { Accept: 'application/x-ndjson' },
    signal: options.signal,
  });
  if (response.status === 404) {
    return { entries: [], source: null };
  }
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const source = readSource(response);
  const entries: PiSessionFileEntry[] = [];
  const body = response.body;
  if (!body) {
    const text = await response.text();
    for (const line of text.split('\n')) {
      parseLine(line, entries, options.onEntry);
    }
    return { entries, source };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      parseLine(buffer.slice(0, newline), entries, options.onEntry);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  parseLine(buffer, entries, options.onEntry);
  return { entries, source };
}

export function stepSessionPath(runId: string): string {
  return `/step-runs/${encodeURIComponent(runId)}/session`;
}

export function agentSessionPath(iterationId: string, agentId: string): string {
  return `/iterations/${encodeURIComponent(iterationId)}/agents/${encodeURIComponent(agentId)}/session`;
}

export function retroSessionPath(runId: string): string {
  return `/retro/${encodeURIComponent(runId)}/session`;
}

export function managerChatSessionPath(issueId: string): string {
  return `/issues/${encodeURIComponent(issueId)}/manager/chat/session`;
}
