import type {
  CompactionReason,
  DelegatedChildStatus,
  DelegationMode,
  RetryKind,
  SessionNoticeLevel,
  SummarizationRetrySource,
} from '../status';

export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface SessionCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  fromProvider?: boolean;
}

export interface SessionSpeed {
  tokensPerSecond: number;
  avgTokensPerSecond: number;
}

export interface SessionQuestion {
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}


export interface SessionStats {
  sessionId?: string;
  model?: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number | null;
  contextUsage: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  } | null;
  avgTokensPerSecond?: number;
  costFromProvider?: boolean;
}

export interface ToolUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

/** One child of a running `subagent` call, as the extension reports it. */
export interface DelegatedChildState {
  agent: string;
  status: DelegatedChildStatus;
  turns: number;
  outputTokens: number;
  contextTokens: number;
  model: string | null;
  /** First line of the task the child was given, shortened. */
  task: string;
  /** Tail of the child's latest assistant text, shortened; empty until it speaks. */
  lastText: string;
}

/**
 * Live view of a delegation, read out of the `subagent` tool's partial result.
 * `dropped` counts children omitted because of the reporting cap.
 */
export interface DelegationProgress {
  mode: DelegationMode | null;
  children: DelegatedChildState[];
  dropped: number;
}

export type SessionEvent =
  | { type: 'text'; text: string }
  | { type: 'text_update'; contentIndex: number; partialText: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'thinking_update'; contentIndex: number; partialText: string }
  | {
      type: 'usage';
      usage: SessionUsage;
      cost: SessionCost | null;
      speed?: SessionSpeed;
    }
  | { type: 'stats'; stats: SessionStats }
  | ({ type: 'question' } & SessionQuestion)
  | { type: 'question_answered'; questionId: string; answer: string }
  | { type: 'tool_use'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_result';
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs: number | null;
      resultText: string;
      usage?: ToolUsage;
      usageMalformed?: boolean;
    }
  | {
      type: 'tool_update';
      toolCallId: string;
      toolName: string;
      partialText: string;
      delegation?: DelegationProgress;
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
  | { type: 'queue'; steering: string[]; followUp: string[] }
  | { type: 'thinking_level'; level: string }
  | { type: 'session_info'; name: string | null }
  | { type: 'notice'; level: SessionNoticeLevel; message: string }
  | { type: 'status'; key: string; text: string | null }
  | {
      type: 'widget';
      key: string;
      lines: string[] | null;
      placement: 'aboveEditor' | 'belowEditor';
    }
  | { type: 'title'; title: string }
  | { type: 'extension_error'; message: string }
  | { type: 'bash'; delta: string }
  | { type: 'editor_text'; text: string }
  | {
      type: 'answer_model';
      model: string | null;
      responseModel: string | null;
      thinkingLevel: string | null;
      providerThinkingLevel: string | null;
    };