import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { IssueRepository, SavedRepo } from '@issue-resolver/shared';
import {
  RepositoriesEditCode,
  updateIssueRepositories,
  UpdateIssueRepositoriesError,
  type IssueRepositoriesInput,
} from '../../api/client';
import FormError from '../../components/FormError';
import ModalShell from '../../components/ModalShell';
import RepoRow, { type RepoRowData } from '../../components/RepoRow';
import { useIssueRepositories } from '../../components/issue-form/useIssueRepositories';
import type { BranchReloadReport } from '../../components/issue-form/useIssueRepositories';
import type { InitialRepository } from '../../components/issue-form/types';
import { btnPrimary, btnSecondary } from '../../components/buttonStyles';
import { inputClass } from '../../components/formStyles';
import { messageOf } from '../../lib/errors';
import { queryKeys } from '../../lib/query-keys';
import { labelClass } from './constants';

export interface RepositoriesEditModalProps {
  issueId: string;
  repositories: IssueRepository[];
  devServerPort: number | null;
  devServerPid: number | null;
  savedRepos: SavedRepo[];
  savedReposLoading: boolean;
  onClose: () => void;
}

interface EditorProps {
  issueId: string;
  repositories: IssueRepository[];
  devServerPort: number | null;
  devServerPid: number | null;
  savedRepos: SavedRepo[];
  savedReposLoading: boolean;
  onClose: () => void;
  requestClose: () => void;
  saving: boolean;
  setSaving: (value: boolean) => void;
}

const CODE_HINTS: Record<RepositoriesEditCode, string> = {
  [RepositoriesEditCode.busy]:
    'Задача занята итерацией — состав репозиториев менять нельзя.',
  [RepositoriesEditCode.devops_active]:
    'Выполняется DevOps-прогон — состав репозиториев менять нельзя.',
  [RepositoriesEditCode.duplicate]: 'Такой репозиторий уже есть в списке.',
  [RepositoriesEditCode.path_collision]:
    'Репозитории занимают одну и ту же папку в рабочей директории.',
  [RepositoriesEditCode.unknown_branch]:
    'Такой ветки в репозитории нет — выбери другую.',
  [RepositoriesEditCode.multiple_dev_servers]:
    'Dev-сервер можно выбрать только для одного репозитория.',
};

function savedRepoIdOf(url: string, savedRepos: SavedRepo[]): string {
  const target = url.trim();
  const match = savedRepos.find(
    (repo) => repo.url === target || repo.cloneUrl === target,
  );
  return match?.id ?? '';
}

function toInitialRows(
  repositories: IssueRepository[],
  savedRepos: SavedRepo[],
): InitialRepository[] {
  return repositories.map((repository) => ({
    id: repository.id,
    repo_id: savedRepoIdOf(repository.repository_url, savedRepos),
    repository_url: repository.repository_url,
    base_branch: repository.branch_name,
    bootstrap_enabled: repository.bootstrap_enabled,
    dev_server: repository.dev_server === true,
    create_mr: repository.create_mr,
  }));
}

function filledRows(rows: RepoRowData[]): RepoRowData[] {
  return rows.filter(
    (row) => row.repo_id.length > 0 || (row.repository_url ?? '').length > 0,
  );
}

function rowLabel(row: RepoRowData, savedRepos: SavedRepo[]): string {
  const saved = savedRepos.find((repo) => repo.id === row.repo_id);
  return saved?.fullName ?? saved?.url ?? row.repository_url ?? row.repo_id;
}

function validateRows(
  rows: RepoRowData[],
  savedRepos: SavedRepo[],
): string | null {
  const seen = new Set<string>();
  for (const row of filledRows(rows)) {
    const key = row.repo_id.length > 0 ? row.repo_id : row.repository_url;
    if (key !== undefined && seen.has(key)) {
      return `${rowLabel(row, savedRepos)} добавлен дважды — оставь одну строку.`;
    }
    seen.add(key ?? '');
  }
  return null;
}

export function toInput(row: RepoRowData): IssueRepositoriesInput {
  const input: IssueRepositoriesInput = {
    bootstrap_enabled: row.bootstrap_enabled,
    dev_server: row.dev_server === true,
    create_mr: row.create_mr === true,
  };
  if (row.id) input.id = row.id;
  if (row.base_branch.length > 0) input.base_branch = row.base_branch;
  if (row.repo_id.length > 0) {
    input.repo_id = row.repo_id;
  } else if (row.repository_url) {
    input.repository_url = row.repository_url;
  }
  return input;
}

function saveErrorMessage(error: unknown): string {
  const base = messageOf(error, 'Не удалось сохранить репозитории');
  if (error instanceof UpdateIssueRepositoriesError && error.code !== null) {
    return `${CODE_HINTS[error.code]} ${base}`;
  }
  return base;
}

function isUnknownBranch(error: unknown): boolean {
  return (
    error instanceof UpdateIssueRepositoriesError &&
    error.code === RepositoriesEditCode.unknown_branch
  );
}

export function branchReloadHint(report: BranchReloadReport): string {
  if (report.attempted === 0) {
    return 'Перечитывать нечего: ни одна строка не выбрана из реестра.';
  }
  if (report.loaded === 0) {
    return 'Перечитать ветки не удалось: git недоступен.';
  }
  if (report.loaded < report.attempted) {
    return (
      `Перечитано ${report.loaded} из ${report.attempted}; ` +
      `не удалось: ${report.failedNames.join(', ')}.`
    );
  }
  return (
    `Перечитано ${report.loaded} из ${report.attempted}; ` +
    'отклонённая ветка осталась в списке — выбери другую.'
  );
}

function devServerNoneHint(port: number | null, pid: number | null): string {
  if (port === null) {
    return 'Dev-сервер не выбран ни для одного репозитория — сервер задачи не запускается.';
  }
  if (pid === null) {
    return `Dev-сервер не выбран: порт ${port} зарезервирован, но dev-сервер не отвечает.`;
  }
  return `Dev-сервер не выбран: сервер на порту ${port} будет остановлен, порт освободится.`;
}

function RepositoriesEditor({
  issueId,
  repositories,
  devServerPort,
  devServerPid,
  savedRepos,
  savedReposLoading,
  onClose,
  requestClose,
  saving,
  setSaving,
}: EditorProps) {
  const queryClient = useQueryClient();  const initial = useMemo(
    () => toInitialRows(repositories, savedRepos),
    [repositories, savedRepos],
  );
  const {
    tags,
    savedReposErrorText,
    repositories: rows,
    reloadBranches,
    updateBaseBranch,
    selectRepository,
    selectTag,
    addRepository,
    toggleRepositoryBootstrap,
    selectRepositoryDevServer,
    clearRepositoryDevServer,
    toggleRepositoryMr,
    removeRepository,
  } = useIssueRepositories(initial);
  const [error, setError] = useState<string | null>(null);
  const [branchesReload, setBranchesReload] = useState<string | null>(null);
  const hasDevServer = rows.some((row) => row.dev_server === true);

  function mrToggleFor(row: RepoRowData) {
    const saved = savedRepos.find((repo) => repo.id === row.repo_id);
    return saved?.writeAccess === true ? toggleRepositoryMr : undefined;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = validateRows(rows, savedRepos);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    setBranchesReload(null);
    try {
      const issue = await updateIssueRepositories(issueId, {
        repositories: filledRows(rows).map(toInput),
      });
      if (issue) {
        queryClient.setQueryData(queryKeys.issue(issueId), issue);
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.issue(issueId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues });
      setSaving(false);
      onClose();
    } catch (submitError) {
      setError(saveErrorMessage(submitError));
      if (isUnknownBranch(submitError)) {
        setBranchesReload('Перечитываем список веток…');
        setBranchesReload(branchReloadHint(await reloadBranches()));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
      <div className="space-y-3">
        {savedReposErrorText && (
          <p role="alert" className="text-xs font-medium text-[#FF0033]">
            {savedReposErrorText}
          </p>
        )}
        {rows.map((row, index) => (
          <RepoRow
            key={index}
            repo={row}
            index={index}
            savedRepos={savedRepos}
            savedReposLoading={savedReposLoading}
            onSelectRepo={selectRepository}
            onUpdateBranch={updateBaseBranch}
            onToggleBootstrap={toggleRepositoryBootstrap}
            onSelectDevServer={selectRepositoryDevServer}
            onToggleMr={mrToggleFor(row)}
            onRemove={removeRepository}
          />
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-testid="add-repository-row"
          onClick={addRepository}
          className={btnSecondary}
        >
          Добавить репозиторий
        </button>
        {tags.length > 0 && (
          <div className="min-w-40">
            <label className={labelClass} htmlFor="repositories-tag-select">
              Добавить из тега
            </label>
            <select
              id="repositories-tag-select"
              data-testid="repositories-tag-select"
              className={inputClass}
              value=""
              onChange={(event) => {
                if (event.target.value) selectTag(event.target.value);
              }}
            >
              <option value="">—</option>
              {tags.map((tag) => (
                <option key={tag.id} value={tag.id}>
                  {tag.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {rows.some((row) => row.bootstrap_enabled) && (
        <button
          type="button"
          data-testid="dev-server-clear"
          onClick={clearRepositoryDevServer}
          className="text-xs font-medium text-[#008F11] underline hover:text-[#00FF41]"
        >
          {hasDevServer
            ? 'Отключить dev-сервер задачи'
            : 'Dev-сервер задачи не выбран'}
        </button>
      )}

      {!hasDevServer && (
        <p
          data-testid="dev-server-none"
          className="text-xs font-medium text-[#FFB000]"
        >
          {devServerNoneHint(devServerPort, devServerPid)}
        </p>
      )}

      {rows.every((row) => mrToggleFor(row) === undefined) && (
        <p className="text-xs text-[#00FF41]/50">
          MR можно включить только для сохранённых репозиториев с правом записи.
        </p>
      )}

      <FormError message={error} />

      {branchesReload !== null && (
        <p
          data-testid="branches-reloaded"
          className="text-xs font-medium text-[#FFB000]"
        >
          {branchesReload}
        </p>
      )}

      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-end">
        <button
          type="button"
          data-testid="repositories-cancel"
          onClick={requestClose}
          disabled={saving}
          title={
            saving ? 'Сохранение выполняется — дождитесь окончания' : undefined
          }
          className={btnSecondary}
        >
          Отмена
        </button>
        <button
          type="submit"
          data-testid="repositories-save"
          disabled={saving}
          className={btnPrimary}
        >
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </div>
    </form>
  );
}

export function RepositoriesEditModal(props: RepositoriesEditModalProps) {
  const [saving, setSavingState] = useState(false);
  const savingRef = useRef(false);

  const setSaving = (value: boolean) => {
    savingRef.current = value;
    setSavingState(value);
  };

  const requestClose = () => {
    if (savingRef.current) return;
    props.onClose();
  };

  return (
    <ModalShell
      onClose={requestClose}
      overlayTestId="repositories-modal-backdrop"
      cardTestId="repositories-edit-modal"
      title={
        <h3 className="glow text-lg font-semibold text-[#00FF41]">
          Репозитории задачи
        </h3>
      }
      classes={{
        overlay: 'bg-[#0D0208]/90 backdrop-blur-sm',
        card: 'border-[#008F11] bg-[#0D0208] p-4 shadow-[0_0_30px_rgba(0,255,65,0.2)]',
        header: 'mb-1',
      }}
    >
      <p className="mb-4 text-sm text-[#00FF41]/60">
        Выбери репозитории задачи, ветки, dev-сервер и merge request. Сохранение
        применяется дифом по строкам: удалённая строка убирается из задачи.
      </p>
      {props.savedReposLoading ? (
        <p data-testid="repositories-loading" className="text-sm text-[#00FF41]/60">
          Загружаем сохранённые репозитории…
        </p>
      ) : (
        <RepositoriesEditor
          {...props}
          requestClose={requestClose}
          saving={saving}
          setSaving={setSaving}
        />
      )}
    </ModalShell>
  );
}

export default RepositoriesEditModal;
