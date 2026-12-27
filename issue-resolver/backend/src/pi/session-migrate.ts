import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  IssueRunKind,
  PipelineStep,
  SessionAddress,
  numberOrNull,
} from '@issue-resolver/shared';
import type {
  AssistantMessage,
  CompactionEntry,
  CompactionReason,
  SessionAnswerModelEvent,
  SessionHeader,
  SessionInfoEntry,
  SessionQuestionAnsweredEvent,
  SessionQuestionEvent,
  SessionStatsEvent,
  SessionUsageEvent,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  ToolUsage,
  Usage,
  UsageEntry,
} from '@issue-resolver/shared';
import { asRecord } from '../util/records';
import { workspaceHostDirFor } from '../workspace/paths';
import { findSessionFileSync } from './session-file';
import { issueSessionDir, sessionDisplayName } from './session-paths';

export type LegacySessionEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; toolCallId: string; toolName: string; args: unknown }
  | SessionQuestionEvent
  | {
      type: 'tool_result';
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs: number | null;
      resultText: string;
      usage?: ToolUsage;
    }
  | SessionQuestionAnsweredEvent
  | SessionUsageEvent
  | SessionStatsEvent
  | {
      type: 'compaction_end';
      reason: CompactionReason;
      summary: string | null;
      aborted: boolean;
      willRetry: boolean;
      errorMessage: string | null;
      tokensBefore: number | null;
      estimatedTokensAfter: number | null;
    }
  | SessionAnswerModelEvent
  | {
      type:
        | 'text_update'
        | 'thinking_update'
        | 'tool_update'
        | 'compaction_start'
        | 'retry_start'
        | 'retry_end'
        | 'queue'
        | 'thinking_level'
        | 'session_info'
        | 'notice'
        | 'status'
        | 'widget'
        | 'title'
        | 'extension_error'
        | 'bash'
        | 'editor_text';
      [key: string]: unknown;
    };

export interface MigratedMessageEntry {
  type: 'message';
  id: string;
  parentId: string | null;
  timestamp: string;
  message: AssistantMessage | ToolResultMessage;
}

export type MigratedSessionLine =
  | SessionHeader
  | SessionInfoEntry
  | MigratedMessageEntry
  | UsageEntry
  | CompactionEntry;

export interface ConvertStepRunInput {
  stepRunId: string;
  issueId: string;
  step: string;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  events: LegacySessionEvent[];
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
};

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: ZERO_COST,
};

const text = (value: unknown): string =>
  typeof value === 'string' ? value : '';

const counter = (value: unknown): number => numberOrNull(value) ?? 0;

export function* convertStepRunEvents(
  input: ConvertStepRunInput,
  droppedByType: Record<string, number>,
): Generator<MigratedSessionLine> {
  const startMs = Date.parse(input.createdAt);
  if (Number.isNaN(startMs)) {
    throw new Error(`invalid created_at: ${input.createdAt}`);
  }
  const updatedMs = Date.parse(input.updatedAt);
  const endMs =
    Number.isNaN(updatedMs) || updatedMs < startMs ? startMs : updatedMs;
  const last = Math.max(input.events.length - 1, 1);
  const timeAt = (index: number): number =>
    startMs + Math.round(((endMs - startMs) * index) / last);
  const iso = (ms: number): string => new Date(ms).toISOString();

  let sequence = 0;
  let parentId: string | null = null;
  const base = (ms: number) => {
    const id = (sequence++).toString(16).padStart(8, '0');
    const entry = { id, parentId, timestamp: iso(ms) };
    parentId = id;
    return entry;
  };

  yield {
    type: 'session',
    version: 3,
    id: `run.${input.stepRunId}`,
    timestamp: iso(startMs),
    cwd: input.cwd,
  };
  yield {
    ...base(startMs),
    type: 'session_info',
    name: sessionDisplayName({
      step: input.step,
      issueId: input.issueId,
      attempt: input.attempt,
    }),
  };

  const pending: (TextContent | ThinkingContent | ToolCall)[] = [];
  let model: string | null = null;

  const takeAssistant = (ms: number): MigratedMessageEntry | undefined => {
    if (pending.length === 0) return undefined;
    const content = pending.splice(0);
    const message: AssistantMessage = {
      role: 'assistant',
      content,
      api: 'unknown',
      provider: 'unknown',
      model: model ?? 'unknown',
      usage: ZERO_USAGE,
      stopReason: content.some((block) => block.type === 'toolCall')
        ? 'toolUse'
        : 'stop',
      timestamp: ms,
    };
    return { ...base(ms), type: 'message', message };
  };

  const drop = (type: string): void => {
    droppedByType[type] = (droppedByType[type] ?? 0) + 1;
  };

  for (let index = 0; index < input.events.length; index += 1) {
    const event = input.events[index];
    const ms = timeAt(index);
    switch (event.type) {
      case 'text':
        pending.push({ type: 'text', text: text(event.text) });
        break;
      case 'thinking':
        pending.push({ type: 'thinking', thinking: text(event.thinking) });
        break;
      case 'tool_use':
        pending.push({
          type: 'toolCall',
          id: text(event.toolCallId),
          name: text(event.toolName),
          arguments: asRecord(event.args) ?? {},
        });
        break;
      case 'question': {
        const args: Record<string, unknown> = {
          title: text(event.title),
          body:
            typeof event.message === 'string'
              ? event.message
              : text(event.title),
          method: event.method,
        };
        if (Array.isArray(event.options)) args.options = event.options;
        if (typeof event.placeholder === 'string') {
          args.placeholder = event.placeholder;
        }
        if (typeof event.prefill === 'string') args.prefill = event.prefill;
        pending.push({
          type: 'toolCall',
          id: text(event.id),
          name: 'round',
          arguments: args,
        });
        break;
      }
      case 'tool_result': {
        const assistant = takeAssistant(ms);
        if (assistant) yield assistant;
        const message: ToolResultMessage = {
          role: 'toolResult',
          toolCallId: text(event.toolCallId),
          toolName: text(event.toolName),
          content: [{ type: 'text', text: text(event.resultText) }],
          isError: event.isError === true,
          timestamp: ms,
        };
        const nested = asRecord(event.usage);
        if (nested) {
          message.usage = {
            input: counter(nested.input),
            output: counter(nested.output),
            cacheRead: counter(nested.cacheRead),
            cacheWrite: counter(nested.cacheWrite),
            totalTokens: counter(nested.totalTokens),
            cost: ZERO_COST,
          };
        }
        if (typeof event.durationMs === 'number') {
          message.details = { durationMs: event.durationMs };
        }
        yield { ...base(ms), type: 'message', message };
        break;
      }
      case 'question_answered': {
        const assistant = takeAssistant(ms);
        if (assistant) yield assistant;
        const message: ToolResultMessage = {
          role: 'toolResult',
          toolCallId: text(event.questionId),
          toolName: 'round',
          content: [{ type: 'text', text: text(event.answer) }],
          isError: false,
          timestamp: ms,
        };
        yield { ...base(ms), type: 'message', message };
        break;
      }
      case 'usage': {
        const usage = asRecord(event.usage);
        const cost = asRecord(event.cost);
        const normalized: Usage = {
          input: counter(usage?.input),
          output: counter(usage?.output),
          cacheRead: counter(usage?.cacheRead),
          cacheWrite: counter(usage?.cacheWrite),
          totalTokens: counter(usage?.total),
          cost: {
            input: counter(cost?.input),
            output: counter(cost?.output),
            cacheRead: counter(cost?.cacheRead),
            cacheWrite: counter(cost?.cacheWrite),
            total: counter(cost?.total),
          },
        };
        yield {
          ...base(ms),
          type: 'usage',
          kind: 'message',
          provider: 'unknown',
          model: model ?? 'unknown',
          usage: normalized,
        };
        break;
      }
      case 'compaction_end': {
        if (typeof event.summary !== 'string' || event.aborted) {
          drop(event.type);
          break;
        }
        const assistant = takeAssistant(ms);
        if (assistant) yield assistant;
        const entryBase = base(ms);
        yield {
          ...entryBase,
          type: 'compaction',
          summary: event.summary,
          firstKeptEntryId: entryBase.id,
          tokensBefore: counter(event.tokensBefore),
          details: { reason: event.reason },
        };
        break;
      }
      case 'answer_model':
        model = event.model ?? event.responseModel ?? model;
        drop(event.type);
        break;
      case 'stats': {
        const statsModel = asRecord(event.stats)?.model;
        if (model === null && typeof statsModel === 'string') {
          model = statsModel;
        }
        drop(event.type);
        break;
      }
      default:
        drop(text(event.type) || 'unknown');
    }
  }

  const assistant = takeAssistant(timeAt(input.events.length - 1));
  if (assistant) yield assistant;
}

export interface SessionMigrationOptions {
  write: boolean;
  workspaceRoot: string;
}

export interface SessionMigrationReport {
  migrated: number;
  skippedExisting: number;
  skippedEmpty: number;
  errors: { stepRunId: string; error: string }[];
  droppedByType: Record<string, number>;
  bytesWritten: number;
  entriesWritten: number;
}

interface StepRunRow {
  id: string;
  issue_id: string | null;
  step: string;
  attempt: number;
  created_at: string;
  updated_at: string;
  run_events: string | null;
  output_events: string | null;
}

const STEP_RUN_ROWS = `
  SELECT r.id, r.issue_id, r.step, r.attempt, r.created_at, r.updated_at,
         r.events AS run_events, o.events AS output_events
  FROM step_runs r
  LEFT JOIN step_outputs o ON o.step_run_id = r.id
  ORDER BY r.created_at, r.rowid
`;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function migrateStepRunSessions(
  db: Database.Database,
  options: SessionMigrationOptions,
): SessionMigrationReport {
  const report: SessionMigrationReport = {
    migrated: 0,
    skippedExisting: 0,
    skippedEmpty: 0,
    errors: [],
    droppedByType: {},
    bytesWritten: 0,
    entriesWritten: 0,
  };
  const rows = db
    .prepare(STEP_RUN_ROWS)
    .iterate() as IterableIterator<StepRunRow>;
  for (const row of rows) {
    try {
      const issueId = (row.issue_id ?? '').trim();
      if (issueId.length === 0) throw new Error('missing issue_id');
      const dir = issueSessionDir(issueId);
      if (!dir) {
        throw new Error('session dir unavailable (PI_STEP_SESSION_DIR is off)');
      }
      const workspaceRoot = options.workspaceRoot;
      const existing =
        findSessionFileSync({ issueId, stepRunId: row.id, workspaceRoot }) ??
        (row.step === PipelineStep.devops
          ? findSessionFileSync({
              issueId,
              sessionId: SessionAddress.forIssueRun(
                issueId,
                IssueRunKind.devops,
              ).toString(),
              workspaceRoot,
            })
          : undefined);
      if (existing) {
        report.skippedExisting += 1;
        continue;
      }
      const raw =
        row.output_events !== null ? row.output_events : row.run_events;
      const parsed: unknown = JSON.parse(raw ?? '[]');
      if (!Array.isArray(parsed)) {
        throw new Error('events blob is not a JSON array');
      }
      const events = parsed as LegacySessionEvent[];
      if (events.length === 0) {
        report.skippedEmpty += 1;
        continue;
      }
      const lines = convertStepRunEvents(
        {
          stepRunId: row.id,
          issueId,
          step: row.step,
          attempt: row.attempt,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          cwd: workspaceHostDirFor(workspaceRoot, issueId),
          events,
        },
        report.droppedByType,
      );
      const stamp = new Date(Date.parse(row.created_at))
        .toISOString()
        .replace(/[:.]/g, '-');
      const target = join(dir, `${stamp}_run.${row.id}.jsonl`);
      if (options.write) {
        mkdirSync(dir, { recursive: true });
        const tmp = `${target}.tmp`;
        writeFileSync(tmp, '');
        for (const line of lines) {
          const encoded = `${JSON.stringify(line)}\n`;
          appendFileSync(tmp, encoded);
          report.bytesWritten += Buffer.byteLength(encoded);
          report.entriesWritten += 1;
        }
        renameSync(tmp, target);
      } else {
        for (const line of lines) {
          report.bytesWritten += Buffer.byteLength(JSON.stringify(line)) + 1;
          report.entriesWritten += 1;
        }
      }
      report.migrated += 1;
    } catch (error) {
      report.errors.push({ stepRunId: row.id, error: errorMessage(error) });
    }
  }
  return report;
}