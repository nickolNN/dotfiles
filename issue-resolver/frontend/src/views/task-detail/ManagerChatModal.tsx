import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RunState, StepRunStatus } from "@issue-resolver/shared";
import type { PiLiveEvent, PiSessionFileEntry } from "@issue-resolver/shared";
import type { ManagerChat } from "../../api/client";
import AgentMarkdown from "../../components/AgentMarkdown";
import ModalShell, { ModalLayout } from "../../components/ModalShell";
import SessionStatsBar from "../../components/SessionStatsBar";
import SessionView from "../../components/SessionView";
import { interpretSession } from "../../components/session-view/pi";
import { stepStatusColor } from "../../theme";
import { inputClass } from "./constants";
import InlineQuestion from "./InlineQuestion";
import { chatAnswerText, useManagerChat } from "./useManagerChat";

interface ManagerChatModalProps {
  issueId: string;
  liveEventsByRun: Record<string, PiLiveEvent[]>;
  onClose: () => void;
  onIterationCreated: (iterationId: string) => void;
}

const SECTION_HEADER =
  "mb-1 text-[10px] uppercase tracking-wider text-[#00FF41]/50";

const QUESTION_CLASS =
  "mb-1 whitespace-pre-wrap break-words border-l-2 border-[#008F11] pl-2 text-sm text-[#00FF41]/80";

const SEND_CLASS =
  "min-h-9 shrink-0 rounded-none border border-[#00FF41] bg-[#003B00] px-3 py-1 text-xs font-medium text-[#00FF41] disabled:opacity-50 transition-base";

interface TurnSources {
  entries: PiSessionFileEntry[];
  live: PiLiveEvent[];
}

interface TurnAnswerProps {
  chat: ManagerChat;
  entries: PiSessionFileEntry[];
  live: PiLiveEvent[];
  answer: string | null;
  running: boolean;
}

function TurnAnswer({ chat, entries, live, answer, running }: TurnAnswerProps) {
  if (entries.length > 0 || live.length > 0) {
    return (
      <SessionView
        entries={entries}
        events={live}
        stats={null}
        showFooter={false}
        hideInfo={true}
        running={running}
        startedAt={chat.created_at}
      />
    );
  }
  if (answer !== null && answer !== "") {
    return (
      <div className="border border-[#008F11] bg-[#002B00]/40 p-2">
        <AgentMarkdown>{answer}</AgentMarkdown>
      </div>
    );
  }
  if (chat.status === RunState.running) {
    return <span className="text-[#FFB000]">⏳ Менеджер отвечает…</span>;
  }
  return <span className="text-[#FF0033]">✕ Ответ не получен</span>;
}

interface ChatTurnProps {
  chat: ManagerChat;
  entries: PiSessionFileEntry[];
  live: PiLiveEvent[];
  answer: string | null;
  running: boolean;
}

function ChatTurn({ chat, entries, live, answer, running }: ChatTurnProps) {
  return (
    <section>
      <h4 className={SECTION_HEADER}>session</h4>
      <p data-testid="manager-chat-question" className={QUESTION_CLASS}>
        {chat.question}
      </p>
      <div
        data-testid="manager-chat-answer"
        className="break-words text-sm text-[#00FF41]"
      >
        <TurnAnswer
          chat={chat}
          entries={entries}
          live={live}
          answer={answer}
          running={running}
        />
      </div>
    </section>
  );
}

export default function ManagerChatModal({
  issueId,
  liveEventsByRun,
  onClose,
  onIterationCreated,
}: ManagerChatModalProps) {
  const {
    chats,
    active,
    asking,
    error,
    streamingAnswer,
    turnEntries,
    turnEvents,
    askedQuestion,
    pendingPropose,
    proposeSubmitting,
    ask,
    respondPropose,
  } = useManagerChat({ issueId, liveEventsByRun, onIterationCreated });
  const [draft, setDraft] = useState("");
  const inputDisabled = active || asking;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);

  const lastChat = chats.length > 0 ? chats[chats.length - 1] : null;
  const liveTurnPending =
    active && (lastChat === null || lastChat.status !== RunState.running);

  function sourcesFor(index: number, isLast: boolean): TurnSources {
    return {
      entries: turnEntries[index] ?? [],
      live: isLast && active ? turnEvents : [],
    };
  }

  function currentSourcesOf(): TurnSources {
    if (liveTurnPending) return { entries: [], live: turnEvents };
    if (lastChat !== null) return sourcesFor(chats.length - 1, true);
    return { entries: [], live: [] };
  }
  const currentSources = currentSourcesOf();

  const statuses = useMemo(
    () =>
      interpretSession({
        entries: currentSources.entries,
        events: currentSources.live,
      }).info.statuses,
    [currentSources.entries, currentSources.live],
  );
  const status: StepRunStatus | null = active
    ? StepRunStatus.running
    : (lastChat?.status ?? null);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 50;
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chats, turnEvents, turnEntries]);

  async function submit() {
    const sent = await ask(draft);
    if (sent) setDraft("");
  }

  return (
    <ModalShell
      layout={ModalLayout.full}
      dialogLabel="Менеджер задачи"
      overlayTestId="manager-chat-modal"
      closeTestId="manager-chat-close"
      onClose={onClose}
      title={<span className="text-[#00FF41]">💬 Менеджер задачи</span>}
      actions={
        status !== null && (
          <span
            className="text-xs uppercase tracking-wider"
            style={{ color: stepStatusColor[status] }}
          >
            {status}
          </span>
        )
      }
      classes={{
        card: "border-[#008F11] bg-[#0D0208]",
        body: "flex min-h-0 flex-1 flex-col",
      }}
    >
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="manager-chat-scroll"
        className="min-h-0 flex-1 space-y-4 overflow-auto py-4 px-2 sm:px-4"
      >
        {chats.length === 0 && !liveTurnPending && (
          <p className="text-xs text-[#00FF41]/50">
            Задайте вопрос о задаче — менеджер ответит и при необходимости
            предложит новую итерацию.
          </p>
        )}
        {chats.map((chat, index) => {
          const isLast = index === chats.length - 1;
          const sources = sourcesFor(index, isLast);
          return (
            <ChatTurn
              key={chat.id}
              chat={chat}
              entries={sources.entries}
              live={sources.live}
              answer={chatAnswerText(chat, isLast ? streamingAnswer : "")}
              running={isLast && active}
            />
          );
        })}
        {liveTurnPending && (
          <section>
            <h4 className={SECTION_HEADER}>session</h4>
            {askedQuestion !== null && (
              <p data-testid="manager-chat-question" className={QUESTION_CLASS}>
                {askedQuestion}
              </p>
            )}
            <div
              data-testid="manager-chat-answer"
              className="break-words text-sm text-[#00FF41]"
            >
              {turnEvents.length > 0 ? (
                <SessionView
                  events={turnEvents}
                  stats={null}
                  showFooter={false}
                  hideInfo={true}
                  running={true}
                  startedAt={null}
                />
              ) : (
                <span className="text-[#FFB000]">⏳ Менеджер отвечает…</span>
              )}
            </div>
          </section>
        )}
      </div>

      <div className="border-t border-[#008F11] py-3 px-2 sm:px-4">
        {pendingPropose && (
          <div data-testid="manager-chat-propose" className="mb-3">
            <InlineQuestion
              question={pendingPropose}
              submitting={proposeSubmitting}
              error={error}
              onSubmit={(payload) => void respondPropose(payload)}
              onCancel={() => void respondPropose({ cancelled: true })}
            />
          </div>
        )}

        {error && !pendingPropose && (
          <p
            role="alert"
            data-testid="manager-chat-error"
            className="mb-2 text-xs font-medium text-[#FF0033]"
          >
            {error}
          </p>
        )}

        <div className="flex items-end gap-2">
          <textarea
            data-testid="manager-chat-input"
            aria-label="Вопрос менеджеру"
            className={inputClass}
            rows={2}
            value={draft}
            placeholder="Ваш вопрос о задаче…"
            disabled={inputDisabled}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                if (!inputDisabled && draft.trim() !== "") void submit();
              }
            }}
          />
          <button
            type="button"
            data-testid="manager-chat-send"
            disabled={inputDisabled || draft.trim() === ""}
            onClick={() => void submit()}
            className={SEND_CLASS}
          >
            {asking ? "Отправка…" : "Спросить"}
          </button>
        </div>
      </div>

      <SessionStatsBar
        entries={currentSources.entries}
        events={currentSources.live}
        stats={null}
        statuses={statuses}
        className="shrink-0 border-t border-[#008F11] px-2 py-2 sm:px-4"
      />
    </ModalShell>
  );
}
