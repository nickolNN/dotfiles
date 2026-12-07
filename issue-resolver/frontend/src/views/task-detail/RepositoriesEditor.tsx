import { useMemo, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { IssueRepository, SavedRepo } from '@issue-resolver/shared';
import { updateIssueRepositories } from '../../api/client';
import FormError from '../../components/FormError';
import RepoRow, { type RepoRowData } from '../../components/RepoRow';
import { useIssueRepositories } from '../../components/issue-form/useIssueRepositories';
import type { InitialRepository } from '../../components/issue-form/types';
import { btnPrimary, btnSecondary } from '../../components/buttonStyles';
import { inputClass } from '../../components/formStyles';
import { queryKeys } from '../../lib/query-keys';
import { labelClass } from './constants';
import {
  branchReloadHint,
  devServerNoneHint,
  filledRows,
  isUnknownBranch,
  savedRepoIdOf,
  saveErrorMessage,
  saveMalformedHint,
  toInput,
  validateRows,
} from './format';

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

export default function RepositoriesEditor({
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
  const queryClient = useQueryClient();
  const initial = useMemo(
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
      const result = await updateIssueRepositories(issueId, {
        repositories: filledRows(rows).map(toInput),
      });
      if (result.state === 'valid') {
        queryClient.setQueryData(queryKeys.issue(issueId), result.issue);
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.issue(issueId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues });
      if (result.state === 'malformed') {
        setError(saveMalformedHint(result.field));
        return;
      }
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
