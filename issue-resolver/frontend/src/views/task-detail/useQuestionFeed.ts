import { useEffect, useMemo, useRef } from "react";
import type { PiLiveEvent, StepRunStatus, StepRunWithLog } from "@issue-resolver/shared";
import { piQuestionOf } from "../../components/session-view/pi";
import type { ChatDraftApi } from "./chat-drafts";
import { isQuestionEligibleStatus } from "./status";
import type { QuestionEvent, StepRunsState } from "./types";
import { AsyncStateStatus } from '../../lib/async-state';

interface UseQuestionFeedInput {
  stepRuns: StepRunsState;
  liveEventsByRun: Record<string, PiLiveEvent[]>;
  liveStatusByRun: Record<string, StepRunStatus>;
  answeredQuestionIds: Set<string>;
  expandedLive: PiLiveEvent[];
  chatDraft: ChatDraftApi;
  statusOf: (run: Pick<StepRunWithLog, "id" | "status">) => StepRunStatus;
  isActiveStatus: (status: StepRunStatus) => boolean;
}

export function useQuestionFeed({
  stepRuns,
  liveEventsByRun,
  liveStatusByRun,
  answeredQuestionIds,
  expandedLive,
  chatDraft,
  statusOf,
  isActiveStatus,
}: UseQuestionFeedInput) {
  const lastScrolledRunRef = useRef<string | null>(null);

  const questionEvents = useMemo<QuestionEvent[]>(() => {
    if (stepRuns.status !== AsyncStateStatus.ready) return [];
    const seen = new Set<string>();
    const questions: QuestionEvent[] = [];
    const push = (question: QuestionEvent) => {
      if (seen.has(question.id)) return;
      seen.add(question.id);
      questions.push(question);
    };
    for (const run of stepRuns.data) {
      if (!isQuestionEligibleStatus(statusOf(run))) continue;
      for (const question of run.questions ?? []) push(question);
      for (const event of liveEventsByRun[run.id] ?? []) {
        const question = piQuestionOf(event);
        if (question) push(question);
      }
    }
    return questions;
  }, [stepRuns, liveEventsByRun, liveStatusByRun]);

  const unansweredQuestions = useMemo(
    () =>
      questionEvents.filter(
        (question) => !answeredQuestionIds.has(question.id),
      ),
    [questionEvents, answeredQuestionIds],
  );

  useEffect(() => {
    if (unansweredQuestions.length > 0) return;
    if (stepRuns.status !== AsyncStateStatus.ready) return;
    const firstRunning = stepRuns.data.find((run) => {
      const status = statusOf(run);
      return isActiveStatus(status);
    });
    if (!firstRunning) {
      lastScrolledRunRef.current = null;
      return;
    }

    if (lastScrolledRunRef.current === firstRunning.id) return;
    lastScrolledRunRef.current = firstRunning.id;

    const timer = setTimeout(() => {
      const el = document.querySelector(
        `[data-step-run-id="${firstRunning.id}"]`,
      );
      if (el instanceof HTMLElement) {
        el.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      }
    }, 100);
    return () => clearTimeout(timer);
  }, [stepRuns, liveStatusByRun, unansweredQuestions]);

  const lastEditorText = useMemo(() => {
    let text: string | null = null;
    for (const event of expandedLive) {
      if (
        event.type === "extension_ui_request" &&
        event.method === "set_editor_text" &&
        typeof event.text === "string"
      ) {
        text = event.text;
      }
    }
    return text;
  }, [expandedLive]);

  useEffect(() => {
    if (lastEditorText !== null) chatDraft.setText(lastEditorText);
  }, [lastEditorText]);

  return { questionEvents, unansweredQuestions };
}
