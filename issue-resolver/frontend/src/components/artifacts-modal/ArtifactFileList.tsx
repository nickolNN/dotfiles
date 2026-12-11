import { useMemo, useState } from 'react';
import type { WorkspaceFile } from '@issue-resolver/shared';
import { resultFileContentUrl } from '../../api/client';
import { formatFileSize, formatFileCount } from '../../lib/format';

interface ArtifactFileListProps {
  issueId: string;
  files: WorkspaceFile[];
  selectedPath: string | null;
  onSelect: (relPath: string) => void;
}

interface Folder {
  dirs: Map<string, Folder>;
  files: WorkspaceFile[];
  /** Files in this subtree, the folder itself included. */
  total: number;
  bytes: number;
}

const searchTerms = (query: string): string[] =>
  query.trim().toLowerCase().split(/\s+/).filter(Boolean);

const matchesQuery = (file: WorkspaceFile, terms: string[]): boolean => {
  const path = file.rel_path.toLowerCase();
  return terms.every((term) => path.includes(term));
};

/** `a/b/c.md` -> ['a', 'a/b']: the folders a file lives in, outermost first. */
function ancestorPaths(relPath: string): string[] {
  const parts = relPath.split('/');
  return parts.slice(0, -1).map((_part, index) => parts.slice(0, index + 1).join('/'));
}

function newFolder(): Folder {
  return { dirs: new Map(), files: [], total: 0, bytes: 0 };
}

function buildTree(files: WorkspaceFile[]): Folder {
  const root = newFolder();
  for (const file of files) {
    const parts = file.rel_path.split('/');
    let node = root;
    node.total += 1;
    node.bytes += file.size;
    for (const part of parts.slice(0, -1)) {
      const child = node.dirs.get(part) ?? newFolder();
      node.dirs.set(part, child);
      node = child;
      node.total += 1;
      node.bytes += file.size;
    }
    node.files.push(file);
  }
  return root;
}

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name);

function FolderRow({
  name,
  folder,
  path,
  open,
  depth,
  onToggle,
}: {
  name: string;
  folder: Folder;
  path: string;
  open: boolean;
  depth: number;
  onToggle: (path: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        data-testid="artifact-folder"
        data-path={path}
        data-open={open}
        onClick={() => onToggle(path)}
        className="flex w-full items-baseline gap-x-2 border-b border-[#008F11]/30 p-2 text-left text-xs text-[#00FF41]/80 hover:bg-[#003B00]/40"
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
      >
        <span aria-hidden="true" className="text-[#00B4FF]">
          {open ? '▾' : '▸'}
        </span>
        <span className="font-medium">{name}/</span>
        <span className="ml-auto shrink-0 text-[#00FF41]/40">
          {folder.total} · {formatFileSize(folder.bytes)}
        </span>
      </button>
    </li>
  );
}

function FileRow({
  issueId,
  file,
  name,
  depth,
  active,
  onSelect,
}: {
  issueId: string;
  file: WorkspaceFile;
  name: string;
  depth: number;
  active: boolean;
  onSelect: (relPath: string) => void;
}) {
  return (
    <li>
      <div
        data-testid="artifact-file"
        data-path={file.rel_path}
        role="button"
        tabIndex={0}
        aria-pressed={active}
        onClick={() => onSelect(file.rel_path)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(file.rel_path);
          }
        }}
        className={`flex cursor-pointer items-baseline gap-x-2 border-b border-[#008F11]/40 p-2 text-xs ${
          active
            ? 'bg-[#003B00] text-[#00FF41]'
            : 'text-[#00FF41]/80 hover:bg-[#003B00]/40'
        }`}
        style={{ paddingLeft: `${depth * 12 + 24}px` }}
        title={file.rel_path}
      >
        <span className="truncate font-medium">{name}</span>
        <span className="ml-auto shrink-0 text-[#00FF41]/50">
          {formatFileSize(file.size)}
        </span>
        <a
          data-testid="artifact-download"
          href={resultFileContentUrl(issueId, file.rel_path)}
          download={file.name}
          onClick={(event) => event.stopPropagation()}
          className="shrink-0 border border-[#008F11] px-2 py-0.5 text-[#00FF41]/80 hover:border-[#00FF41] hover:text-[#00FF41]"
        >
          Скачать
        </a>
      </div>
    </li>
  );
}

function TreeRows({
  issueId,
  folder,
  path,
  depth,
  isOpen,
  selectedPath,
  onSelect,
  onToggle,
}: {
  issueId: string;
  folder: Folder;
  path: string;
  depth: number;
  isOpen: (path: string) => boolean;
  selectedPath: string | null;
  onSelect: (relPath: string) => void;
  onToggle: (path: string) => void;
}) {
  const dirNames = [...folder.dirs.keys()].sort();
  const childRows = dirNames.map((name) => {
    const childPath = path ? `${path}/${name}` : name;
    return (
      <FolderNode
        key={childPath}
        issueId={issueId}
        name={name}
        path={childPath}
        folder={folder.dirs.get(name) as Folder}
        depth={depth}
        open={isOpen(childPath)}
        isOpen={isOpen}
        selectedPath={selectedPath}
        onSelect={onSelect}
        onToggle={onToggle}
      />
    );
  });
  return (
    <>
      {childRows}
      {folder.files.sort(byName).map((file) => (
        <FileRow
          key={file.rel_path}
          issueId={issueId}
          file={file}
          name={file.name}
          depth={depth}
          active={selectedPath === file.rel_path}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}

function FolderNode({
  issueId,
  name,
  path,
  folder,
  depth,
  open,
  isOpen,
  selectedPath,
  onSelect,
  onToggle,
}: {
  issueId: string;
  name: string;
  path: string;
  folder: Folder;
  depth: number;
  open: boolean;
  isOpen: (path: string) => boolean;
  selectedPath: string | null;
  onSelect: (relPath: string) => void;
  onToggle: (path: string) => void;
}) {
  return (
    <>
      <FolderRow
        name={name}
        folder={folder}
        path={path}
        open={open}
        depth={depth}
        onToggle={onToggle}
      />
      {open && (
        <TreeRows
          issueId={issueId}
          folder={folder}
          path={path}
          depth={depth + 1}
          isOpen={isOpen}
          selectedPath={selectedPath}
          onSelect={onSelect}
          onToggle={onToggle}
        />
      )}
    </>
  );
}

export default function ArtifactFileList({
  issueId,
  files,
  selectedPath,
  onSelect,
}: ArtifactFileListProps) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [expandedAll, setExpandedAll] = useState(false);

  const terms = searchTerms(query);
  const searching = terms.length > 0;

  const visible = useMemo(
    () => (searching ? files.filter((file) => matchesQuery(file, terms)) : files),
    [files, searching, terms],
  );
  const tree = useMemo(() => buildTree(visible), [visible]);

  // A search hides the folders you would have to click through, and the
  // selected file must never be stranded inside a closed folder.
  const forced = useMemo(() => {
    if (!searching && !selectedPath) return expanded;
    const open = new Set(expanded);
    if (selectedPath) ancestorPaths(selectedPath).forEach((p) => open.add(p));
    return open;
  }, [expanded, searching, selectedPath]);

  const isOpen = (path: string): boolean =>
    searching || expandedAll || forced.has(path);

  const toggle = (path: string): void => {
    setExpandedAll(false);
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-col border-b border-[#008F11] sm:w-1/3 sm:border-b-0 sm:border-r">
      <div className="flex flex-col gap-1 border-b border-[#008F11]/60 p-2">
        <input
          data-testid="artifact-search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Поиск по пути, напр. figma token"
          aria-label="Поиск по файлам"
          className="w-full border border-[#008F11] bg-[#0D0208] px-2 py-1 text-xs text-[#00FF41] placeholder:text-[#00FF41]/30 focus:border-[#00FF41] focus:outline-none"
        />
        <div className="flex items-center gap-2 text-[10px] text-[#00FF41]/50">
          <span data-testid="artifact-match-count">
            {searching
              ? `${visible.length} из ${files.length}`
              : formatFileCount(files.length)}
          </span>
          <button
            type="button"
            data-testid="artifact-expand-all"
            onClick={() => setExpandedAll(true)}
            className="ml-auto border border-[#008F11] px-1.5 py-0.5 text-[#00FF41]/70 hover:border-[#00FF41] hover:text-[#00FF41]"
          >
            развернуть всё
          </button>
          <button
            type="button"
            data-testid="artifact-collapse-all"
            onClick={() => {
              setExpandedAll(false);
              setExpanded(new Set());
            }}
            className="border border-[#008F11] px-1.5 py-0.5 text-[#00FF41]/70 hover:border-[#00FF41] hover:text-[#00FF41]"
          >
            свернуть
          </button>
        </div>
      </div>
      <ul className="min-h-0 flex-1 overflow-auto">
        <TreeRows
          issueId={issueId}
          folder={tree}
          path=""
          depth={0}
          isOpen={isOpen}
          selectedPath={selectedPath}
          onSelect={onSelect}
          onToggle={toggle}
        />
        {searching && visible.length === 0 && (
          <li data-testid="artifact-empty" className="p-2 text-xs text-[#FFB000]">
            Ничего не найдено по «{query}».
          </li>
        )}
      </ul>
    </div>
  );
}
