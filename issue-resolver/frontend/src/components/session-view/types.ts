import type {
  CompactionReason,
  DelegationProgress,
  PiLiveEvent,
  PiSessionFileEntry,
  RetryKind,
  SessionNoticeLevel,
  SessionNoticeReason,
  SessionQuestion,
  SessionStats,
  SummarizationRetrySource,
} from '@issue-resolver/shared';

export type SessionViewItem =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | ({ type: 'question' } & SessionQuestion)
  | { type: 'tool_use'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_result';
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs: number | null;
      resultText: string;
    }
  | { type: 'compaction_start'; reason: CompactionReason }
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
  | {
      type: 'retry_start';
      kind: RetryKind;
      attempt: number | null;
      maxAttempts: number | null;
      delayMs: number | null;
      errorMessage: string | null;
      source: SummarizationRetrySource | null;
      reason: CompactionReason | null;
    }
  | {
      type: 'retry_end';
      kind: RetryKind;
      success: boolean | null;
      attempt: number | null;
      finalError: string | null;
    }
  | {
      type: 'notice';
      level: SessionNoticeLevel;
      message: string;
      reason?: SessionNoticeReason;
    }
  | { type: 'extension_error'; message: string }
  | {
      type: 'answer_model';
      model: string | null;
      responseModel: string | null;
      thinkingLevel: string | null;
      providerThinkingLevel: string | null;
    };

export type QuestionEvent = Extract<SessionViewItem, { type: 'question' }>;
export type CompactionEvent = Extract<
  SessionViewItem,
  { type: 'compaction_start' | 'compaction_end' }
>;
export type RetryEvent = Extract<
  SessionViewItem,
  { type: 'retry_start' | 'retry_end' }
>;
export type NoticeEvent = Extract<SessionViewItem, { type: 'notice' }>;
export type AnswerModelEvent = Extract<
  SessionViewItem,
  { type: 'answer_model' }
>;

export const ToolStatus = Object.freeze({
  running: 'running',
  done: 'done',
  waiting: 'waiting',
} as const);
export type ToolStatus = (typeof ToolStatus)[keyof typeof ToolStatus];

export const WorkingPhaseKind = Object.freeze({
  tool: 'tool',
  thinking: 'thinking',
  text: 'text',
  idle: 'idle',
} as const);
export type WorkingPhaseKind =
  (typeof WorkingPhaseKind)[keyof typeof WorkingPhaseKind];

export type WorkingPhase =
  | { kind: typeof WorkingPhaseKind.tool; toolName: string }
  | { kind: typeof WorkingPhaseKind.thinking }
  | { kind: typeof WorkingPhaseKind.text }
  | { kind: typeof WorkingPhaseKind.idle };

export interface SessionSources {
  entries?: readonly PiSessionFileEntry[];
  events?: readonly PiLiveEvent[];
}

export interface SessionViewProps extends SessionSources {
  stats?: SessionStats | null;
  emptyMessage?: string;
  running?: boolean;
  startedAt?: string | null;
  showFooter?: boolean;
  hideInfo?: boolean;
  hideWorking?: boolean;
  infoOnly?: boolean;
  onRecallQueued?: (text: string) => void;
}

export interface SessionWidget {
  key: string;
  lines: string[];
}

export interface SessionInfo {
  sessionName: string | null;
  thinkingLevel: string | null;
  queue: SessionQueue | null;
  statuses: Array<{ key: string; text: string }>;
  widgetsAbove: SessionWidget[];
  widgetsBelow: SessionWidget[];
  title: string | null;
  editorText: string | null;
}

export interface SessionQueue {
  steering: string[];
  followUp: string[];
}

export interface ToolResultInfo {
  isError: boolean;
  durationMs: number | null;
}

export interface AnalyzedEvents {
  visible: SessionViewItem[];
  partialByCallId: Map<string, string>;
  delegationByCallId: Map<string, DelegationProgress>;
  resultByCallId: Map<string, ToolResultInfo>;
  answersByQuestionId: Map<string, string>;
  bashText: string | null;
  liveThinking: string | null;
  liveText: string | null;
  info: SessionInfo;
}

export interface EventMaps {
  partialByCallId: Map<string, string>;
  delegationByCallId: Map<string, DelegationProgress>;
  resultByCallId: Map<string, ToolResultInfo>;
  answersByQuestionId: Map<string, string>;
}
