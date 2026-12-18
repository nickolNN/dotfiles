import { useState } from "react";
import { RunState } from "@issue-resolver/shared";
import type { SessionEvent } from "../../api/session-events";
import AgentMarkdown from "../../components/AgentMarkdown";
import ModalShell, { ModalLayout } from "../../components/ModalShell";
import { inputClass } from "./constants";
import InlineQuestion from "./InlineQuestion";
import { chatAnswerText, useManagerChat } from "./useManagerChat";

interface ManagerChatModalProps {
  issueId: string;
  liveEventsByRun: Record<string, SessionEvent[]>;
  onClose: () => void;
  onIterationCreated: (iterationId: string) => void;
}

const SEND_CLASS =
  "min-h-9 shrink-0 rounded-none border border-[#00FF41] bg-[#003B00] px-4 py-1 text-sm font-medium text-[#00FF41] hover:bg-[#00FF41] hover:text-[#0D0208] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-[#003B00] disabled:hover:text-[#00FF41] transition-base";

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
    pendingPropose,
    proposeSubmitting,
    ask,
    respondPropose,
  } = useManagerChat({ issueId, liveEventsByRun, onIterationCreated });
  const [draft, setDraft] = useState("");
  const inputDisabled = active || asking;

  async function submit() {
    const sent = await ask(draft);
    if (sent) setDraft("");
  }

  return (
    <ModalShell
      layout={ModalLayout.card}
      dialogLabel="Менеджер задачи"
      overlayTestId="manager-chat-modal"
      closeTestId="manager-chat-close"
      onClose={onClose}
      title={<span className="text-[#00FF41]">💬 Менеджер задачи</span>}
      classes={{
        card: "border-[#008F11] bg-[#0D0208]",
        body: "px-4 py-3",
      }}
    >
      <div
        data-testid="manager-chat-history"
        className="max-h-[50vh] space-y-3 overflow-y-auto"
      >
        {chats.length === 0 && (
          <p className="text-xs text-[#00FF41]/50">
            Задайте вопрос о задаче — менеджер ответит и при необходимости
            предложит новую итерацию.
          </p>
        )}
        {chats.map((chat) => {
          const answer = chatAnswerText(chat, streamingAnswer);
          return (
            <div key={chat.id} className="space-y-1">
              <p
                data-testid="manager-chat-question"
                className="whitespace-pre-wrap break-words border-l-2 border-[#008F11] pl-2 text-sm text-[#00FF41]/80"
              >
                {chat.question}
              </p>
              <div
                data-testid="manager-chat-answer"
                className="break-words border border-[#008F11] bg-[#002B00]/40 p-2 text-sm text-[#00FF41]"
              >
                {answer !== null && answer !== "" && (
                  <AgentMarkdown>{answer}</AgentMarkdown>
                )}
                {answer === "" && chat.status === RunState.running && (
                  <span className="text-[#FFB000]">⏳ Менеджер отвечает…</span>
                )}
                {answer === null && (
                  <span className="text-[#FF0033]">✕ Ответ не получен</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {pendingPropose && (
        <div data-testid="manager-chat-propose" className="mt-3">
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
          className="mt-2 text-xs font-medium text-[#FF0033]"
        >
          {error}
        </p>
      )}

      <div className="mt-3 flex items-end gap-2">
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
    </ModalShell>
  );
}
