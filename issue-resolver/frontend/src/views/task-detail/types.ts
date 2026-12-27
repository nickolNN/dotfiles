import type {
  Issue,
  Iteration,
  PiLiveEvent,
  PiSessionFileEntry,
  SessionQuestionEvent,
  StepRunStatus,
  StepRunWithLog,
  WorkspaceProgressStatus,
} from "@issue-resolver/shared";
import type { AsyncState } from "../../lib/async-state";

export type QuestionEvent = SessionQuestionEvent;

export type SendMode = "prompt" | "steer" | "followUp";

const SEND_MODES: readonly SendMode[] = ["prompt", "steer", "followUp"];

export function isSendMode(value: string): value is SendMode {
  return SEND_MODES.some((mode) => mode === value);
}

export type WorkspaceProgressRow = {
  key: string;
  step: string;
  repo?: string;
  status: WorkspaceProgressStatus;
  message?: string;
  devPort?: number;
};

export type WorkspaceProgressBoard = {
  steps: WorkspaceProgressRow[];
  finished: boolean;
  fading: boolean;
  dismissed: boolean;
};

export type ArtifactMeta = {
  status: number;
  contentType: string;
  source: string | null;
  mtime: string | null;
};

export type IssuePage = { issue: Issue; iterations: Iteration[] };

export type LoadState = AsyncState<IssuePage>;

export type StepRunsState = AsyncState<StepRunWithLog[]>;

export interface TaskDetailProps {
  issueId?: string | null;
  autoOpenResult?: boolean;
}
export interface StepLogTarget {
  title: string;
  attempt: number;
  status: StepRunStatus;
  active: boolean;
  entries: PiSessionFileEntry[];
  live: PiLiveEvent[];
  stats: StepRunWithLog["stats"];
  stdout: string;
  stderr: string;
  report: string | null;
  startedAt: string | undefined;
  sessionId: string;
}

export interface StepLogIteration {
  id: string | null;
  aborting: boolean;
  abortError: string | null;
  onAbort: (iterationId: string) => void;
}
