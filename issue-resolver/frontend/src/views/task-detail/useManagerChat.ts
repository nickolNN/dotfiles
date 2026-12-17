import { messageOf } from "../../lib/errors";
import { useMemo, useState } from "react";
import { IssueRunKind, RunState, SessionAddress } from "@issue-resolver/shared";
import {
  askManager,
  getManagerChat,
  sendManagerUiResponse,
  type ManagerChat,
  type ManagerChatResponse,
} from "../../api/client";
import type { SessionEvent } from "../../api/session-events";
import type { QuestionEvent } from "./types";
import { useStatusPoll } from "./useStatusPoll";

const PROPOSE_TITLE = "Предложить итерацию";

interface UseManagerChatInput {
  issueId: string;
  liveEventsByRun: Record<string, SessionEvent[]>;
  onIterationCreated?: (iterationId: string) => void;
}

export function useManagerChat({
  issueId,
  liveEventsByRun,
  onIterationCreated,
}: UseManagerChatInput) {
  const [chats, setChats] = useState<ManagerChat[]>([]);
  const [active, setActive] = useState(false);
  const [pendingProposal, setPendingProposal] = useState<
    ManagerChatResponse["pending_proposal"]
  >(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeAskRunId, setActiveAskRunId] = useState<string | null>(null);
  const [proposeSubmitting, setProposeSubmitting] = useState(false);
  const [answeredIds, setAnsweredIds] = useState<Set<string>>(() => new Set());

  const askRunId = SessionAddress.forIssueRun(
    issueId,
    IssueRunKind.managerAsk,
  ).toString();
  const askEvents = liveEventsByRun[askRunId] ?? [];

  const pollRef = useStatusPoll<ManagerChatResponse>({
    enabled: true,
    fetch: () => getManagerChat(issueId),
    apply: (next) => {
      setChats(next.chats);
      setActive(next.active);
      setPendingProposal(next.pending_proposal);
      if (!next.active) setActiveAskRunId(null);
    },
    onError: () => {
      setError("Не удалось загрузить чат менеджера — сервер не отвечает");
    },
  });

  const streamingAnswer = useMemo(
    () =>
      askEvents
        .filter((event) => event.type === "text")
        .map((event) => event.text)
        .join(""),
    [askEvents],
  );

  const pendingPropose = useMemo<QuestionEvent | null>(() => {
    for (const event of askEvents) {
      if (
        event.type === "question" &&
        event.method === "confirm" &&
        event.title === PROPOSE_TITLE &&
        !answeredIds.has(event.id)
      ) {
        return event;
      }
    }
    if (pendingProposal !== null && !answeredIds.has(pendingProposal.id)) {
      return {
        type: "question",
        id: pendingProposal.id,
        method: "confirm",
        title: pendingProposal.title,
        message: pendingProposal.message,
      };
    }
    return null;
  }, [askEvents, answeredIds, pendingProposal]);

  async function ask(question: string): Promise<boolean> {
    const trimmed = question.trim();
    if (!trimmed || active || asking) return false;
    setError(null);
    setAsking(true);
    try {
      const result = await askManager(issueId, trimmed);
      setActiveAskRunId(result.askRunId);
      setActive(true);
      pollRef.current();
      return true;
    } catch (askError) {
      setError(messageOf(askError, "Не удалось отправить вопрос менеджеру"));
      return false;
    } finally {
      setAsking(false);
    }
  }

  async function respondPropose(payload: {
    confirmed?: boolean;
    value?: string;
    cancelled?: boolean;
  }): Promise<void> {
    if (!pendingPropose || proposeSubmitting) return;
    const questionId = pendingPropose.id;
    setError(null);
    setProposeSubmitting(true);
    try {
      const result = await sendManagerUiResponse(issueId, {
        id: questionId,
        ...payload,
      });
      setAnsweredIds((current) => {
        const next = new Set(current);
        next.add(questionId);
        return next;
      });
      if (result.iterationId) onIterationCreated?.(result.iterationId);
      pollRef.current();
    } catch (respondError) {
      setError(messageOf(respondError, "Не удалось ответить на предложение"));
    } finally {
      setProposeSubmitting(false);
    }
  }

  return {
    chats,
    active,
    asking,
    error,
    activeAskRunId,
    askRunId,
    streamingAnswer,
    pendingPropose,
    proposeSubmitting,
    ask,
    respondPropose,
  };
}

export function chatAnswerText(
  chat: ManagerChat,
  streamingAnswer: string,
): string | null {
  if (chat.answer !== null) return chat.answer;
  if (chat.status === RunState.running) return streamingAnswer;
  return null;
}
