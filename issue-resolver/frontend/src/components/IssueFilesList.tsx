import { useState } from 'react';
import type { IssueFile } from '@issue-resolver/shared';
import { fileContentUrl } from '../api/client';
import { formatFileSize, formatFileCount } from '../lib/format';

interface IssueFilesListProps {
  files: IssueFile[];
  onDelete?: (fileId: string) => void;
  deletingId?: string | null;
}

const searchableText = (file: IssueFile): string =>
  `${file.name} ${file.rel_path ?? ''}`.toLowerCase();

export default function IssueFilesList({
  files,
  onDelete,
  deletingId = null,
}: IssueFilesListProps) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? files.filter((file) => searchableText(file).includes(needle))
    : files;

  if (files.length === 0) return null;

  return (
    <>
      <div className="mt-2 flex items-center gap-2">
        <input
          data-testid="issue-file-search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Поиск по имени файла"
          aria-label="Поиск по файлам"
          className="min-w-0 flex-1 border border-[#008F11] bg-[#0D0208] px-2 py-1 text-xs text-[#00FF41] placeholder:text-[#00FF41]/30 focus:border-[#00FF41] focus:outline-none"
        />
        <span
          data-testid="issue-file-count"
          className="shrink-0 text-[10px] text-[#00FF41]/50"
        >
          {needle
            ? `${visible.length} из ${files.length}`
            : formatFileCount(files.length)}
        </span>
      </div>
      {needle && visible.length === 0 ? (
        <p
          data-testid="issue-file-empty"
          className="mt-2 text-xs text-[#FFB000]"
        >
          Ничего не найдено по «{query}».
        </p>
      ) : (
      <ul data-testid="issue-files-inline" className="mt-2 space-y-1">
        {visible.map((file) => (
        <li
          key={file.id}
          data-testid="issue-file"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border border-[#008F11]/40 px-3 py-2 text-sm"
        >
          <span className="min-w-0 flex-1 truncate text-[#00FF41]">
            {file.name}
          </span>
          <span className="shrink-0 text-xs text-[#00FF41]/50">
            {formatFileSize(file.size)}
          </span>
          <a
            data-testid="issue-file-download"
            href={fileContentUrl(file.id)}
            download={file.name}
            onClick={(event) => event.stopPropagation()}
            className="min-h-9 inline-flex shrink-0 items-center rounded-none border border-[#008F11] px-3 py-1 text-xs font-medium text-[#00FF41]/80 hover:border-[#00FF41] hover:text-[#00FF41]"
          >
            Скачать
          </a>
          {onDelete && (
            <button
              type="button"
              data-testid="issue-file-delete"
              aria-label={`Удалить ${file.name}`}
              disabled={deletingId === file.id}
              onClick={(event) => {
                event.stopPropagation();
                onDelete(file.id);
              }}
              className="shrink-0 px-1 text-[#008F11] hover:text-[#FF0033] disabled:opacity-40"
            >
              ✕
            </button>
          )}
        </li>
      ))}
      </ul>
      )}
    </>
  );
}