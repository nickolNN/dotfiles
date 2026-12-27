import {
  SSEStream,
  StepRunStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import type {
  PiLiveEvent,
  SSEEvent,
  SessionNoticeEvent,
  SessionNoticeLevel,
  SessionNoticeReason,
  SessionQuestionEvent,
  SessionStats,
} from '@issue-resolver/shared';
import { nowIso } from '../db/rows';
import type { SseHub } from '../sse/hub';
import type {
  StepAgentInfo,
  StepSessionRegistry,
} from './session-registry';
import {
  isNoticeSignal,
  isQuestionAnsweredSignal,
  noticeFromUiRequest,
  questionFromUiRequest,
} from './session-signals';
import type { QuestionStatus } from '../workflow/iteration/contracts';

export type StepDomainEvent = SessionQuestionEvent | SessionNoticeEvent;

export interface AgentSessionDeps {
  sse: Pick<SseHub, 'publish'>;
  control?: StepSessionRegistry;
  store?: {
    appendStepRunEvent(stepRunId: string, event: StepDomainEvent): Promise<void>;
    updateStepRun(
      stepRunId: string,
      patch: { status?: StepRunStatus; feedback?: string | null },
    ): Promise<unknown>;
  };
  onQuestionStatus?: (status: QuestionStatus) => void;
}

export interface AgentSessionInput {
  issueId: string;
  iterationId?: string;
  sessionId: string;
  persistStepRunId?: string;
  heartbeatMs?: number;
  onEvent?: (event: PiLiveEvent) => void;
}

export interface SessionSnapshot {
  stdout: string;
  stderr: string;
  notices: SessionNoticeEvent[];
  stats: SessionStats | null;
}

export interface AgentSession {
  callbacks: {
    onStdout: (chunk: string, agent?: StepAgentInfo) => void;
    onStderr: (chunk: string, agent?: StepAgentInfo) => void;
    onEvent: (event: PiLiveEvent, agent?: StepAgentInfo) => void;
  };
  activity(): number;
  snapshot(): SessionSnapshot;
  setStats(stats: SessionStats | null): void;
  stop(): void;
}

const STREAM_TAIL_CHARS = 512_000;

function appendTail(previous: string, chunk: string): string {
  if (previous.length + chunk.length <= STREAM_TAIL_CHARS) return previous + chunk;
  return (previous + chunk).slice(-STREAM_TAIL_CHARS);
}

export function streamEvent(
  issueId: string,
  iterationId: string | undefined,
  stepRunId: string,
  stream: NonNullable<SSEEvent['stream']>,
  data: string,
  agentId?: string,
): SSEEvent {
  return {
    type: 'log',
    issueId,
    ...(iterationId ? { iterationId } : {}),
    stepRunId,
    ...(agentId ? { agentId } : {}),
    stream,
    data,
    ts: nowIso(),
  };
}

export const noticeEvent = (
  level: SessionNoticeLevel,
  message: string,
  reason?: SessionNoticeReason,
): SessionNoticeEvent => ({
  type: 'notice',
  level,
  message,
  ...(reason ? { reason } : {}),
});

export function stepEvent(
  issueId: string,
  iterationId: string | undefined,
  stepRunId: string,
  event: PiLiveEvent,
  agentId?: string,
): SSEEvent {
  return {
    type: 'step_event',
    issueId,
    ...(iterationId ? { iterationId } : {}),
    stepRunId,
    ...(agentId ? { agentId } : {}),
    stream: 'system',
    data: JSON.stringify(event),
    ts: nowIso(),
  };
}

export function startAgentSession(
  deps: AgentSessionDeps,
  input: AgentSessionInput,
): AgentSession {
  const { issueId, iterationId, sessionId } = input;
  let stdout = '';
  let stderr = '';
  const notices: SessionNoticeEvent[] = [];
  let stats: SessionStats | null = null;
  let activity = 0;

  const append = (event: StepDomainEvent) => {
    if (!input.persistStepRunId || !deps.store) return;
    void deps.store
      .appendStepRunEvent(input.persistStepRunId, event)
      .catch((error) =>
        console.error('agent session: failed to persist event', error),
      );
  };

  const heartbeat =
    input.persistStepRunId && deps.store && input.heartbeatMs
      ? setInterval(() => {
          void deps.store
            ?.updateStepRun(input.persistStepRunId as string, {
              status: StepRunStatus.running,
            })
            .catch(() => {});
        }, input.heartbeatMs)
      : null;
  heartbeat?.unref?.();

  return {
    callbacks: {
      onStdout(chunk, agent) {
        activity += 1;
        stdout = appendTail(stdout, chunk);
        deps.sse.publish(
          streamEvent(issueId, iterationId, sessionId, SSEStream.stdout, chunk, agent?.id),
        );
      },
      onStderr(chunk, agent) {
        activity += 1;
        stderr = appendTail(stderr, chunk);
        deps.sse.publish(
          streamEvent(issueId, iterationId, sessionId, SSEStream.stderr, chunk, agent?.id),
        );
      },
      onEvent(event, agent) {
        activity += 1;
        input.onEvent?.(event);
        deps.sse.publish(
          stepEvent(issueId, iterationId, sessionId, event, agent?.id),
        );
        if (isNoticeSignal(event)) {
          notices.push(event);
          append(event);
          return;
        }
        if (isQuestionAnsweredSignal(event)) {
          deps.onQuestionStatus?.(TaskStatus.running);
          return;
        }
        const question = questionFromUiRequest(event);
        if (question) {
          deps.onQuestionStatus?.(TaskStatus.question);
          append(question);
          return;
        }
        const notice = noticeFromUiRequest(event);
        if (notice) append(notice);
      },
    },
    activity: () => activity,
    snapshot: () => ({ stdout, stderr, notices, stats }),
    setStats: (next) => {
      stats = next;
    },
    stop: () => {
      if (heartbeat) clearInterval(heartbeat);
    },
  };
}
