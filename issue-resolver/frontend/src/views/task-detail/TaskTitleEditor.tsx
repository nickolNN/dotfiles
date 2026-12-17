import { useRef, useState } from "react";
import { useRenameIssue } from "../../stores/queries";
import FormError from "../../components/FormError";
import PencilIcon from "../../components/icons/PencilIcon";
import { inputClass } from "./constants";

const TITLE_MAX_LENGTH = 200;
const EMPTY_TITLE_HINT = "Название не может быть пустым";
const LONG_TITLE_HINT = `Название не должно превышать ${TITLE_MAX_LENGTH} символов`;

function titleHint(trimmed: string): string | null {
  if (trimmed === "") return EMPTY_TITLE_HINT;
  if (trimmed.length > TITLE_MAX_LENGTH) return LONG_TITLE_HINT;
  return null;
}

interface TaskTitleEditorProps {
  issueId: string;
  title: string;
}

export default function TaskTitleEditor({
  issueId,
  title,
}: TaskTitleEditorProps) {
  const rename = useRenameIssue();
  const editorRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const trimmed = draft.trim();
  const hint = titleHint(trimmed);

  function startEdit() {
    rename.reset();
    setDraft(title);
    setEditing(true);
  }

  function cancel() {
    rename.reset();
    setEditing(false);
  }

  function save() {
    if (hint !== null || rename.isPending) return;
    rename.mutate(
      { id: issueId, title: trimmed },
      { onSuccess: () => setEditing(false) },
    );
  }

  if (!editing) {
    return (
      <>
        <h2 className="glow min-w-0 break-words text-xl font-semibold text-[#00FF41]">
          {title}
        </h2>
        <button
          type="button"
          data-testid="rename-issue"
          aria-label="Переименовать задачу"
          title="Переименовать задачу"
          onClick={startEdit}
          className="shrink-0 text-[#00FF41]/60 hover:text-[#00FF41] transition-base"
        >
          <PencilIcon className="h-4 w-4" />
        </button>
      </>
    );
  }

  return (
    <div
      ref={editorRef}
      data-testid="rename-editor"
      className="flex min-w-0 flex-1 flex-col gap-1"
    >
      <div className="flex items-center gap-2">
        <input
          type="text"
          aria-label="Название задачи"
          data-testid="rename-input"
          className={`${inputClass} min-w-0 flex-1`}
          value={draft}
          autoFocus
          disabled={rename.isPending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              save();
            }
            if (event.key === "Escape" && !rename.isPending) cancel();
          }}
          onBlur={(event) => {
            if (rename.isPending) return;
            const next = event.relatedTarget;
            if (next !== null && editorRef.current?.contains(next)) return;
            cancel();
          }}
        />
        <button
          type="button"
          data-testid="rename-save"
          aria-label="Сохранить название"
          title="Сохранить название"
          disabled={rename.isPending}
          onClick={save}
          className="shrink-0 rounded-none border border-[#008F11] px-2 py-1 text-sm text-[#00FF41] hover:border-[#00FF41] disabled:opacity-50 transition-base"
        >
          ✓
        </button>
        <button
          type="button"
          data-testid="rename-cancel"
          aria-label="Отменить переименование"
          title="Отменить переименование"
          disabled={rename.isPending}
          onClick={cancel}
          className="shrink-0 rounded-none border border-[#008F11] px-2 py-1 text-sm text-[#00FF41]/70 hover:border-[#00FF41] hover:text-[#00FF41] disabled:opacity-50 transition-base"
        >
          ✗
        </button>
      </div>
      <FormError
        message={hint ?? rename.error?.message}
        className="text-xs font-medium text-[#FF0033]"
      />
    </div>
  );
}
