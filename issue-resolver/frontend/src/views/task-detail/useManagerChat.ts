import { messageOf } from "../../lib/errors";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  IssueRunKind,
  RunState,
  SessionAddress,
  type PiLiveEvent,
  type PiSessionFileEntry,
} from "@issue-resolver/shared";
import {
  askManager,
  getManagerChat,
  managerChatSessionPath,
  sendManagerUiResponse,
  type ManagerChat,
  type ManagerChatResponse,
} from "../../api/client";
import { useSessionHistory } from "../../hooks/useSessionHistory";
import {
  interpretSession,
  piQuestionOf,
  splitTurnsByUser,
} from "../../components/session-view/pi";
import type { QuestionEvent } from "./types";
import { useStatusPoll } from "./useStatusPoll";

const PROPOSE_TITLE = "Предложить итерацию";

interface UseManagerChatInput {
  issueId: string;
  liveEventsByRun: Record<string, PiLiveEvent[]>;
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
  const [turnOffset, setTurnOffset] = useState(0);
  const [askedQuestion, setAskedQuestion] = useState<string | null>(null);
  const [proposeSubmitting, setProposeSubmitting] = useState(false);
  const [answeredIds, setAnsweredIds] = useState<Set<string>>(() => new Set());
  const [historyVersion, setHistoryVersion] = useState(0);

  const askRunId = SessionAddress.forIssueRun(
    issueId,
    IssueRunKind.managerAsk,
  ).toString();
  const askEvents = liveEventsByRun[askRunId] ?? [];

  const history = useSessionHistory(
    managerChatSessionPath(issueId),
    historyVersion,
  );
  const turnEntries = useMemo<PiSessionFileEntry[][]>(
    () => splitTurnsByUser(history.entries),
    [history.entries],
  );

  const turnEvents = useMemo(
    () => askEvents.slice(turnOffset),
    [askEvents, turnOffset],
  );

  const prevTurnCountRef = useRef(0);
  const prevActiveRef = useRef(false);
  useEffect(() => {
    const grew = chats.length > prevTurnCountRef.current;
    const settled = prevActiveRef.current && !active;
    prevTurnCountRef.current = chats.length;
    prevActiveRef.current = active;
    if (grew || settled) setHistoryVersion((version) => version + 1);
  }, [chats.length, active]);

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

  const streamingAnswer = useMemo(() => {
    const analyzed = interpretSession({ events: turnEvents });
    const completed = analyzed.visible
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("");
    return completed + (analyzed.liveText ?? "");
  }, [turnEvents]);

  const pendingPropose = useMemo<QuestionEvent | null>(() => {
    for (const event of askEvents) {
      const question = piQuestionOf(event);
      if (
        question &&
        question.method === "confirm" &&
        question.title === PROPOSE_TITLE &&
        !answeredIds.has(question.id)
      ) {
        return question;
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
    const offset = askEvents.length;
    setError(null);
    setAsking(true);
    try {
      const result = await askManager(issueId, trimmed);
      setActiveAskRunId(result.askRunId);
      setTurnOffset(offset);
      setAskedQuestion(trimmed);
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
    turnEntries,
    turnEvents,
    askedQuestion,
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
