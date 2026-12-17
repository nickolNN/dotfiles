import { useId } from "react";

const WORKSPACE_MISSING_LABEL = "Файлы задачи отсутствуют";
const WORKSPACE_MISSING_DESCRIPTION =
  "Чекаут репозитория отсутствует или неполон: папка удалена, клон не выполнялся или был прерван, либо на диске только частичный (shallow/blobless) клон — для репозитория, который нужно собирать или пушить, полный перенос ещё предстоит";

export default function WorkspaceMissingBadge() {
  const descriptionId = useId();
  return (
    <>
      <span
        role="note"
        data-testid="workspace-missing"
        aria-label={WORKSPACE_MISSING_LABEL}
        aria-describedby={descriptionId}
        title={WORKSPACE_MISSING_DESCRIPTION}
        className="shrink-0 border border-[#FFB000] px-2 py-0.5 text-xs font-medium text-[#FFB000]"
      >
        {WORKSPACE_MISSING_LABEL}
      </span>
      <span
        id={descriptionId}
        data-testid="workspace-missing-description"
        className="sr-only"
      >
        {WORKSPACE_MISSING_DESCRIPTION}
      </span>
    </>
  );
}