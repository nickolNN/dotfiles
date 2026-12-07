import type { SavedRepo } from '@issue-resolver/shared';
import { inputClass, labelClass } from './formStyles';

export interface RepoRowData {
  id?: string;
  repo_id: string;
  repository_url?: string;
  base_branch: string;
  bootstrap_enabled: boolean;
  dev_server?: boolean;
  create_mr?: boolean;
  branches: string[];
  branchesLoading: boolean;
}

export interface RepoRowProps {
  repo: RepoRowData;
  index: number;
  savedRepos: SavedRepo[];
  savedReposLoading: boolean;
  onSelectRepo: (index: number, repoId: string) => void;
  onUpdateBranch: (index: number, value: string) => void;
  onToggleBootstrap: (index: number) => void;
  onRemove: (index: number) => void;
  onSelectDevServer?: (index: number) => void;
  onToggleMr?: (index: number) => void;
}

const DEV_SERVER_RADIO = 'issue-dev-server-row';

function branchOptionsFor(repo: RepoRowData): string[] {
  if (repo.base_branch.length === 0) return [];
  if (repo.branches.includes(repo.base_branch)) return repo.branches;
  return [repo.base_branch, ...repo.branches];
}

function branchPlaceholder(repo: RepoRowData): string {
  if (repo.branchesLoading) return 'Загружаем…';
  if (repo.repo_id) return 'нет веток';
  return '—';
}

export default function RepoRow({
  repo,
  index,
  savedRepos,
  savedReposLoading,
  onSelectRepo,
  onUpdateBranch,
  onToggleBootstrap,
  onRemove,
  onSelectDevServer,
  onToggleMr,
}: RepoRowProps) {
  const selectedRepo = savedRepos.find((item) => item.id === repo.repo_id);
  const branchOptions = branchOptionsFor(repo);

  return (
    <div
      data-testid="repo-row"
      className="space-y-2 border border-[#008F11]/40 p-3"
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-end">
        <div className="min-w-0 flex-1">
          <label className={labelClass} htmlFor={`repository-select-${index}`}>
            Репозиторий
          </label>
          <select
            id={`repository-select-${index}`}
            data-testid={`repository-select-${index}`}
            className={inputClass}
            value={repo.repo_id}
            disabled={savedReposLoading}
            onChange={(event) => onSelectRepo(index, event.target.value)}
          >
            <option value="">
              {savedReposLoading ? 'Загружаем…' : 'Выберите репозиторий'}
            </option>
            {savedRepos.map((item) => (
              <option key={item.id} value={item.id}>
                {item.fullName ?? item.url}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0 flex-1">
          <label className={labelClass} htmlFor={`repository-branch-${index}`}>
            Базовая ветка
          </label>
          <select
            id={`repository-branch-${index}`}
            data-testid={`repository-branch-${index}`}
            className={inputClass}
            value={repo.base_branch}
            disabled={!repo.repo_id || repo.branchesLoading}
            onChange={(event) => onUpdateBranch(index, event.target.value)}
          >
            {branchOptions.length === 0 && (
              <option value="">{branchPlaceholder(repo)}</option>
            )}
            {branchOptions.map((branch) => (
              <option key={branch} value={branch}>
                {branch}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className="min-h-12 w-full rounded-none border border-[#008F11] px-3 py-2 text-sm text-[#008F11] hover:bg-[#008F11]/20 hover:text-[#00FF41] disabled:opacity-40 md:w-auto"
          onClick={() => onRemove(index)}
        >
          Удалить
        </button>
      </div>
      {selectedRepo && (
        <p className="text-xs text-[#00FF41]/50">
          {selectedRepo.url}
          {selectedRepo.defaultBranch
            ? ` · ветка по умолчанию: ${selectedRepo.defaultBranch}`
            : ''}
        </p>
      )}
      {selectedRepo && !repo.branchesLoading && branchOptions.length === 0 && (
        <p data-testid="repo-row-empty" className="text-xs text-[#FFB000]">
          У репозитория нет веток — дождитесь первого коммита.
        </p>
      )}
      {!selectedRepo && repo.repository_url && (
        <p
          data-testid="repo-url-unmatched"
          className="text-xs text-[#FFB000]"
        >
          {repo.repository_url} — репозиторий не найден среди сохранённых, MR
          для него недоступен.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
        <button
          type="button"
          role="switch"
          aria-checked={repo.bootstrap_enabled === true}
          onClick={() => onToggleBootstrap(index)}
          className="flex min-h-12 items-center gap-3 text-sm font-medium text-[#00FF41]/80"
        >
          <span
            aria-hidden="true"
            className={`relative inline-flex h-6 w-11 shrink-0 items-center border transition-colors ${
              repo.bootstrap_enabled
                ? 'border-[#00FF41] bg-[#003B00]'
                : 'border-[#008F11] bg-[#0D0208]'
            }`}
          >
            <span
              className={`absolute h-4 w-4 transition-transform ${
                repo.bootstrap_enabled
                  ? 'translate-x-6 bg-[#00FF41]'
                  : 'translate-x-1 bg-[#008F11]'
              }`}
            />
          </span>
          Dev сервер
        </button>
        {onSelectDevServer !== undefined && (
          <label
            className="flex items-center gap-2 text-sm text-[#00FF41]/80"
            title={
              repo.bootstrap_enabled === false
                ? 'Доступно только при включённом тумблере «Dev сервер»'
                : 'Показывать порт dev-сервера этой задачи в этой строке'
            }
          >
            <input
              type="radio"
              name={DEV_SERVER_RADIO}
              data-testid={`repo-dev-server-${index}`}
              checked={repo.dev_server === true}
              disabled={repo.bootstrap_enabled === false}
              onChange={() => onSelectDevServer(index)}
              className="h-4 w-4 accent-[#00FF41]"
            />
            dev-сервер задачи
          </label>
        )}
        {onToggleMr !== undefined && (
          <label
            className="flex items-center gap-2 text-sm text-[#00FF41]/80"
            title="Создавать merge request для этого репозитория"
          >
            <input
              type="checkbox"
              data-testid={`repo-mr-${index}`}
              checked={repo.create_mr === true}
              onChange={() => onToggleMr(index)}
              className="h-4 w-4 accent-[#00FF41]"
            />
            MR
          </label>
        )}
      </div>
    </div>
  );
}