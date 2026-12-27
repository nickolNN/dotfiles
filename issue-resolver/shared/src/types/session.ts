import type {
  DelegatedChildStatus,
  DelegationMode,
  SessionNoticeLevel,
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

export type SessionQuestion = {
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
};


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

export const SessionNoticeReason = Object.freeze({
  max_tokens: 'max_tokens',
} as const);
export type SessionNoticeReason =
  (typeof SessionNoticeReason)[keyof typeof SessionNoticeReason];

export type SessionUsageEvent = {
  type: 'usage';
  usage: SessionUsage;
  cost: SessionCost | null;
  speed?: SessionSpeed;
};

export type SessionStatsEvent = {
  type: 'stats';
  stats: SessionStats;
};

export type SessionQuestionEvent = {
  type: 'question';
  id: string;
  method: SessionQuestion['method'];
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
};

export type SessionQuestionAnsweredEvent = {
  type: 'question_answered';
  questionId: string;
  answer: string;
};

export type SessionNoticeEvent = {
  type: 'notice';
  level: SessionNoticeLevel;
  message: string;
  reason?: SessionNoticeReason;
};

export type SessionAnswerModelEvent = {
  type: 'answer_model';
  model: string | null;
  responseModel: string | null;
  thinkingLevel: string | null;
  providerThinkingLevel: string | null;
};