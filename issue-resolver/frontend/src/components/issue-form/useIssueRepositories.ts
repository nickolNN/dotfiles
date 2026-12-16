import { useEffect, useRef, useState } from 'react';
import type { SavedRepo, Tag } from '@issue-resolver/shared';
import { getRepositoryBranches } from '../../api/client';
import { messageOf } from '../../lib/errors';
import { useSavedRepos, useTags } from '../../stores/queries';
import type { RepoRowData } from '../RepoRow';
import type { InitialRepository } from './types';

function withBranches(
  repository: RepoRowData,
  branches: string[],
): RepoRowData {
  const options =
    repository.base_branch && !branches.includes(repository.base_branch)
      ? [repository.base_branch, ...branches]
      : branches;
  return { ...repository, branches: options, branchesLoading: false };
}

function loadBranches(
  repoId: string,
  matches: (repository: RepoRowData, index: number) => boolean,
  setRepositories: (
    update: (current: RepoRowData[]) => RepoRowData[],
  ) => void,
  isCancelled: () => boolean,
): Promise<boolean> {
  return getRepositoryBranches(repoId)
    .then((branches) => {
      if (isCancelled()) return false;
      setRepositories((current) =>
        current.map((repository, index) =>
          matches(repository, index)
            ? withBranches(repository, branches)
            : repository,
        ),
      );
      return true;
    })
    .catch(() => {
      if (isCancelled()) return false;
      setRepositories((current) =>
        current.map((repository, index) =>
          matches(repository, index)
            ? { ...repository, branchesLoading: false }
            : repository,
        ),
      );
      return false;
    });
}

export type BranchReloadReport = {
  attempted: number;
  loaded: number;
  failedNames: string[];
};

interface IssueRepositories {
  repositories: RepoRowData[];
  savedRepos: SavedRepo[];
  savedReposLoading: boolean;
  savedReposErrorText: string | null;
  tags: Tag[];
  mrRepositories: RepoRowData[];
  reloadBranches: () => Promise<BranchReloadReport>;
  updateBaseBranch: (index: number, value: string) => void;
  selectRepository: (index: number, repoId: string) => void;
  selectTag: (tagId: string) => void;
  addRepository: () => void;
  toggleRepositoryBootstrap: (index: number) => void;
  selectRepositoryDevServer: (index: number) => void;
  clearRepositoryDevServer: () => void;
  toggleRepositoryMr: (index: number) => void;
  removeRepository: (index: number) => void;
}

export interface UseIssueRepositoriesOptions {
  defaultDevServer?: boolean;
}

function withDefaultDevServer(rows: RepoRowData[]): RepoRowData[] {
  if (rows.some((row) => row.dev_server === true)) return rows;
  const index = rows.findIndex((row) => row.bootstrap_enabled);
  return index < 0
    ? rows
    : rows.map((row, position) =>
        position === index ? { ...row, dev_server: true } : row,
      );
}

export function useIssueRepositories(
  initial?: InitialRepository[],
  options?: UseIssueRepositoriesOptions,
): IssueRepositories {
  const [repositories, setRepositories] = useState<RepoRowData[]>(() => {
    const rows = (initial ?? []).map((repository) => ({
      id: repository.id,
      repo_id: repository.repo_id,
      repository_url: repository.repository_url,
      base_branch: repository.base_branch,
      bootstrap_enabled: repository.bootstrap_enabled ?? true,
      dev_server: repository.dev_server === true,
      create_mr: repository.create_mr === true,
      branches: [],
      branchesLoading: Boolean(repository.repo_id),
    }));
    return withDefault(rows);
  });

  const {
    data: savedRepos = [],
    isLoading: savedReposLoading,
    error: savedReposError,
  } = useSavedRepos();
  const { data: tags = [] } = useTags();
  const savedReposErrorText = savedReposError
    ? messageOf(savedReposError)
    : null;

  const initialRepositoriesRef = useRef(initial);
  const rowsRef = useRef(repositories);
  const aliveRef = useRef(true);

  useEffect(() => {
    rowsRef.current = repositories;
  }, [repositories]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    const initialRows = initialRepositoriesRef.current ?? [];

    initialRows.forEach((row, index) => {
      if (!row.repo_id) return;
      loadBranches(
        row.repo_id,
        (repository, position) =>
          position === index && repository.repo_id === row.repo_id,
        setRepositories,
        () => !aliveRef.current,
      );
    });
  }, []);

  function withDefault(rows: RepoRowData[]): RepoRowData[] {
    return options?.defaultDevServer ? withDefaultDevServer(rows) : rows;
  }

  function updateBaseBranch(index: number, value: string) {
    setRepositories((current) =>
      current.map((repository, i) =>
        i === index ? { ...repository, base_branch: value } : repository,
      ),
    );
  }

  function selectRepository(index: number, repoId: string) {
    const saved = savedRepos.find((repo) => repo.id === repoId);
    setRepositories((current) =>
      current.map((repository, i) =>
        i === index
          ? {
              ...repository,
              repo_id: repoId,
              base_branch: saved?.defaultBranch ?? '',
              branches: [],
              branchesLoading: Boolean(repoId),
            }
          : repository,
      ),
    );

    if (!repoId) return;
    loadBranches(
      repoId,
      (repository, i) => i === index && repository.repo_id === repoId,
      setRepositories,
      () => !aliveRef.current,
    );
  }

  function selectTag(tagId: string) {
    const tag = tags.find((item) => item.id === tagId);
    if (!tag) return;

    const existing = new Set(
      repositories.map((repository) => repository.repo_id),
    );
    const additions: RepoRowData[] = [];
    for (const tr of tag.repositories) {
      const repoId = tr.repository.id;
      if (!repoId || existing.has(repoId)) continue;
      existing.add(repoId);
      additions.push({
        repo_id: repoId,
        base_branch: tr.repository.defaultBranch ?? '',
        bootstrap_enabled: tr.bootstrap_enabled,
        dev_server: false,
        create_mr: false,
        branches: [],
        branchesLoading: true,
      });
    }
    if (additions.length === 0) return;

    const baseIndex = repositories.length;
    setRepositories((current) => withDefault([...current, ...additions]));

    additions.forEach((row, position) => {
      const index = baseIndex + position;
      loadBranches(
        row.repo_id,
        (repository, i) => i === index && repository.repo_id === row.repo_id,
        setRepositories,
        () => !aliveRef.current,
      );
    });
  }

  function addRepository() {
    setRepositories((current) =>
      withDefault([
        ...current,
        {
          repo_id: '',
          base_branch: '',
          bootstrap_enabled: true,
          dev_server: false,
          create_mr: false,
          branches: [],
          branchesLoading: false,
        },
      ]),
    );
  }

  function toggleRepositoryBootstrap(index: number) {
    setRepositories((current) =>
      current.map((repository, i) =>
        i === index
          ? {
              ...repository,
              bootstrap_enabled: !repository.bootstrap_enabled,
              dev_server: repository.bootstrap_enabled
                ? false
                : repository.dev_server,
            }
          : repository,
      ),
    );
  }

  function selectRepositoryDevServer(index: number) {
    setRepositories((current) => {
      const target = current[index];
      if (target === undefined || !target.bootstrap_enabled) return current;
      return current.map((repository, position) => ({
        ...repository,
        dev_server: position === index,
      }));
    });
  }

  function clearRepositoryDevServer() {
    setRepositories((current) =>
      current.map((repository) =>
        repository.dev_server ? { ...repository, dev_server: false } : repository,
      ),
    );
  }

  function toggleRepositoryMr(index: number) {
    setRepositories((current) =>
      current.map((repository, i) =>
        i === index ? { ...repository, create_mr: !repository.create_mr } : repository,
      ),
    );
  }

  function removeRepository(index: number) {
    setRepositories((current) => current.filter((_, i) => i !== index));
  }

  function repoLabel(row: RepoRowData): string {
    const saved = savedRepos.find((repo) => repo.id === row.repo_id);
    return (
      saved?.fullName ?? saved?.url ?? row.repository_url ?? row.repo_id
    );
  }

  async function reloadBranches(): Promise<BranchReloadReport> {
    const targets = rowsRef.current.flatMap((row, index) =>
      row.repo_id.length > 0 ? [{ index, row }] : [],
    );

    if (targets.length === 0) {
      return { attempted: 0, loaded: 0, failedNames: [] };
    }

    setRepositories((current) =>
      current.map((row) =>
        row.repo_id.length > 0 ? { ...row, branchesLoading: true } : row,
      ),
    );

    const results = await Promise.all(
      targets.map(({ index, row }) =>
        loadBranches(
          row.repo_id,
          (repository, position) =>
            position === index && repository.repo_id === row.repo_id,
          setRepositories,
          () => !aliveRef.current,
        ),
      ),
    );

    const failedNames = targets
      .filter((_, position) => !results[position])
      .map(({ row }) => repoLabel(row));

    return {
      attempted: targets.length,
      loaded: results.filter(Boolean).length,
      failedNames,
    };
  }

  const mrRepositories = repositories.filter(
    (repository) =>
      repository.repo_id &&
      savedRepos.find((repo) => repo.id === repository.repo_id)
        ?.writeAccess === true,
  );

  return {
    repositories,
    savedRepos,
    savedReposLoading,
    savedReposErrorText,
    tags,
    mrRepositories,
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
  };
}