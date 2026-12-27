import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  RunState,
  StepRunStatus,
  type PiLiveEvent,
  type PiSessionFileEntry,
  type StepRunWithLog,
} from "@issue-resolver/shared";
import { stepSessionPath } from "../../api/client";
import { useSessionHistory } from "../../hooks/useSessionHistory";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { STEP_LABELS } from "./constants";
import type { StepRunsState } from "./types";
import type { useReportState } from "./useReportState";
import { useChatDraft } from "./chat-drafts";
import { useAgentChat } from "./useAgentChat";
import { AsyncStateStatus } from '../../lib/async-state';

interface ModalTarget {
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

interface UseStepLogModalInput {
  expandedStepRunId: string | null;
  setExpandedStepRunId: Dispatch<SetStateAction<string | null>>;
  stepRuns: StepRunsState;
  liveEventsByRun: Record<string, PiLiveEvent[]>;
  report: ReturnType<typeof useReportState>;
  devopsExpanded: boolean;
  setDevopsExpanded: Dispatch<SetStateAction<boolean>>;
  devopsRunLog: StepRunWithLog | null;
  devopsRunId: string;
  statusOf: (run: StepRunWithLog) => StepRunStatus;
  isActiveStatus: (status: StepRunStatus) => boolean;
}

interface ActiveSource {
  historyPath: string;
  liveKey: string;
}

export function useStepLogModal({
  expandedStepRunId,
  setExpandedStepRunId,
  stepRuns,
  liveEventsByRun,
  report,
  devopsExpanded,
  setDevopsExpanded,
  devopsRunLog,
  devopsRunId,
  statusOf,
  isActiveStatus,
}: UseStepLogModalInput) {
  const modalScrollRef = useRef<HTMLDivElement | null>(null);
  const modalPinnedRef = useRef(true);
  const liveRef = useRef(liveEventsByRun);
  liveRef.current = liveEventsByRun;

  const expandedStepRun =
    expandedStepRunId !== null && stepRuns.status === AsyncStateStatus.ready
      ? (stepRuns.data.find((run) => run.id === expandedStepRunId) ?? null)
      : null;

  let activeSource: ActiveSource | null = null;
  if (expandedStepRun) {
    activeSource = {
      historyPath: stepSessionPath(expandedStepRun.id),
      liveKey: expandedStepRun.id,
    };
  } else if (report.reportExpanded) {
    activeSource = {
      historyPath: stepSessionPath(report.reportRunId),
      liveKey: report.reportRunId,
    };
  } else if (devopsExpanded && devopsRunLog) {
    activeSource = {
      historyPath: stepSessionPath(devopsRunLog.id),
      liveKey: devopsRunId,
    };
  }

  const historyPath = activeSource?.historyPath ?? null;
  const history = useSessionHistory(historyPath);
  const [liveBoundary, setLiveBoundary] = useState<PiLiveEvent | null>(null);
  const sourceKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (historyPath === sourceKeyRef.current) return;
    sourceKeyRef.current = historyPath;
    if (historyPath === null || !activeSource) {
      setLiveBoundary(null);
      return;
    }
    const buffer = liveRef.current[activeSource.liveKey] ?? [];
    setLiveBoundary(buffer.at(-1) ?? null);
  }, [historyPath]);

  const liveBuffer = activeSource
    ? (liveEventsByRun[activeSource.liveKey] ?? [])
    : [];
  const targetEntries = history.entries;
  let targetLive = liveBuffer;
  if (targetEntries.length > 0 && liveBoundary) {
    const boundaryIndex = liveBuffer.indexOf(liveBoundary);
    targetLive =
      boundaryIndex >= 0 ? liveBuffer.slice(boundaryIndex + 1) : liveBuffer;
  }

  const devopsLive = liveEventsByRun[devopsRunId] ?? [];
  const expandedLive = expandedStepRun
    ? (liveEventsByRun[expandedStepRun.id] ?? [])
    : [];

  let modalTarget: ModalTarget | null = null;
  if (expandedStepRun) {
    modalTarget = {
      title: STEP_LABELS[expandedStepRun.step],
      attempt: expandedStepRun.attempt,
      status: statusOf(expandedStepRun),
      active: isActiveStatus(statusOf(expandedStepRun)),
      entries: targetEntries,
      live: targetLive,
      stats: expandedStepRun.stats ?? null,
      stdout: expandedStepRun.stdout,
      stderr: expandedStepRun.stderr,
      report: expandedStepRun.report,
      startedAt: expandedStepRun.created_at,
      sessionId: expandedStepRun.iteration_id ?? "",
    };
  } else if (report.reportExpanded) {
    modalTarget = {
      title: STEP_LABELS.manager,
      attempt: 1,
      status: report.reportOutcomeStatus,
      active: report.reportPhase === RunState.running,
      entries: targetEntries,
      live: targetLive,
      stats: report.reportRunLog?.stats ?? null,
      stdout: report.reportRunLog?.stdout ?? "",
      stderr: report.reportRunLog?.stderr ?? "",
      report: null,
      startedAt: report.reportStartedAt,
      sessionId: report.reportRunId,
    };
  } else if (devopsExpanded && devopsRunLog) {
    const devopsStatus = statusOf(devopsRunLog);
    modalTarget = {
      title: STEP_LABELS.devops,
      attempt: devopsRunLog.attempt,
      status: devopsStatus,
      active: isActiveStatus(devopsStatus),
      entries: targetEntries,
      live: targetLive,
      stats: devopsRunLog.stats ?? null,
      stdout: devopsRunLog.stdout,
      stderr: devopsRunLog.stderr,
      report: null,
      startedAt: devopsRunLog.created_at,
      sessionId: devopsRunId,
    };
  }

  const chatDraft = useChatDraft(modalTarget?.sessionId ?? "");
  const chat = useAgentChat(
    chatDraft,
    modalTarget?.sessionId ?? null,
    modalTarget?.active ?? false,
  );

  function closeModal() {
    setExpandedStepRunId(null);
    report.collapse();
    setDevopsExpanded(false);
  }

  const handleModalScroll = useCallback(() => {
    const el = modalScrollRef.current;
    if (!el) return;
    modalPinnedRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 50;
  }, []);

  useEffect(() => {
    const el = modalScrollRef.current;
    if (el && modalPinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [modalTarget?.entries, modalTarget?.live]);

  useEscapeKey(
    expandedStepRunId !== null || report.reportExpanded,
    closeModal,
  );

  return {
    modalTarget,
    modalScrollRef,
    handleModalScroll,
    closeModal,
    chatDraft,
    chat,
    expandedStepRun,
    expandedLive,
    devopsLive,
    historyError: history.error,
  };
}
