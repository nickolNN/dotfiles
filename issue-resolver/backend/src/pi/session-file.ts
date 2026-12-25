import {
  closeSync,
  createReadStream,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { PiSessionFileEntry } from '@issue-resolver/shared';
import { asRecord } from '../util/records';
import { DEFAULT_WORKSPACE_ROOT, workspaceHostDirFor } from '../workspace/paths';
import { issueSessionDir } from './session-paths';

const HEADER_READ_BYTES = 64 * 1024;

export interface SessionFileLocation {
  path: string;
  sessionId: string;
  source: 'live' | 'archive';
}

export interface FindSessionFileParams {
  issueId: string;
  stepRunId?: string;
  sessionId?: string;
  workspaceRoot?: string;
  sessionDir?: string;
}

interface Candidate {
  path: string;
  mtimeMs: number;
}

export async function findSessionFile(
  params: FindSessionFileParams,
): Promise<SessionFileLocation | undefined> {
  return findSessionFileSync(params);
}

export function findSessionFileSync(
  params: FindSessionFileParams,
): SessionFileLocation | undefined {
  const sessionId =
    params.sessionId ??
    (params.stepRunId !== undefined ? `run.${params.stepRunId}` : undefined);
  if (!sessionId || params.issueId.trim().length === 0) return undefined;

  if (params.sessionDir) {
    const live = bestInDir(params.sessionDir, sessionId);
    return live ? { path: live.path, sessionId, source: 'live' } : undefined;
  }

  const liveDir = issueSessionDir(params.issueId);
  if (liveDir) {
    const live = bestInDir(liveDir, sessionId);
    if (live) return { path: live.path, sessionId, source: 'live' };
  }

  let best: Candidate | undefined;
  for (const dir of archiveDirs(params.issueId, params.workspaceRoot)) {
    const found = bestInDir(dir, sessionId);
    if (found && (!best || found.mtimeMs > best.mtimeMs)) best = found;
  }
  return best ? { path: best.path, sessionId, source: 'archive' } : undefined;
}

function archiveDirs(issueId: string, workspaceRoot?: string): string[] {
  const root = workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const reportsDir = join(workspaceHostDirFor(root, issueId), 'reports');
  try {
    return readdirSync(reportsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(reportsDir, entry.name));
  } catch {
    return [];
  }
}

function bestInDir(dir: string, sessionId: string): Candidate | undefined {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  let best: Candidate | undefined;
  for (const name of names) {
    if (!name.endsWith('.jsonl') || !name.includes(sessionId)) continue;
    const path = join(dir, name);
    try {
      if (headerId(path) !== sessionId) continue;
      const { mtimeMs } = statSync(path);
      if (!best || mtimeMs > best.mtimeMs) best = { path, mtimeMs };
    } catch {
      continue;
    }
  }
  return best;
}

function headerId(path: string): string | undefined {
  const handle = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(HEADER_READ_BYTES);
    const bytesRead = readSync(handle, buffer, 0, HEADER_READ_BYTES, 0);
    const text = buffer.toString('utf8', 0, bytesRead);
    const lf = text.indexOf('\n');
    const line = lf === -1 ? text : text.slice(0, lf);
    const record = asRecord(JSON.parse(line));
    if (!record || record.type !== 'session' || typeof record.id !== 'string') {
      return undefined;
    }
    return record.id;
  } catch {
    return undefined;
  } finally {
    closeSync(handle);
  }
}

export interface SessionFileReader {
  entries: AsyncIterableIterator<PiSessionFileEntry>;
  readonly malformedLineCount: number;
}

type ParsedLine =
  | { kind: 'entry'; entry: PiSessionFileEntry }
  | { kind: 'empty' }
  | { kind: 'malformed' };

function parseLine(raw: string): ParsedLine {
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (line.trim().length === 0) return { kind: 'empty' };
  try {
    return { kind: 'entry', entry: JSON.parse(line) as PiSessionFileEntry };
  } catch {
    return { kind: 'malformed' };
  }
}

export function readSessionFile(path: string): SessionFileReader {
  let malformed = 0;

  async function* iterate(): AsyncGenerator<PiSessionFileEntry> {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    for await (const chunk of createReadStream(path)) {
      pending += decoder.write(chunk as Buffer);
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const raw of lines) {
        const parsed = parseLine(raw);
        if (parsed.kind === 'malformed') malformed += 1;
        if (parsed.kind === 'entry') yield parsed.entry;
      }
    }
    const parsed = parseLine(pending + decoder.end());
    if (parsed.kind === 'malformed') malformed += 1;
    if (parsed.kind === 'entry') yield parsed.entry;
  }

  return {
    entries: iterate(),
    get malformedLineCount() {
      return malformed;
    },
  };
}