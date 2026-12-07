import type { GitPrepareResult } from '../../git/service';

export interface BootstrapRepository {
  id: string;
  repository_url: string;
  base_branch: string;
  bootstrap_enabled?: boolean;
}

export type BootstrapGate = (workspace: {
  repoUrl: string;
  branch: string;
}) => boolean;

export type IssueRepositoryIdLookup = (workspace: {
  repoUrl: string;
  branch: string;
}) => string | null;

function repositoryKey(repoUrl: string, branch: string): string {
  return `${repoUrl}\u0000${branch}`;
}

export function bootstrapGate(
  repositories: BootstrapRepository[],
): BootstrapGate {
  const byKey = new Map(
    repositories.map((repo) => [
      repositoryKey(repo.repository_url, repo.base_branch),
      repo.bootstrap_enabled !== false,
    ]),
  );
  const byUrl = new Map(
    repositories.map((repo) => [
      repo.repository_url,
      repo.bootstrap_enabled !== false,
    ]),
  );

  return (workspace) =>
    byKey.get(repositoryKey(workspace.repoUrl, workspace.branch)) ??
    byUrl.get(workspace.repoUrl) ??
    true;
}

export function issueRepositoryIds(
  repositories: BootstrapRepository[],
): IssueRepositoryIdLookup {
  const byKey = new Map(
    repositories.map((repo) => [
      repositoryKey(repo.repository_url, repo.base_branch),
      repo.id,
    ]),
  );
  const byUrl = new Map(
    repositories.map((repo) => [repo.repository_url, repo.id]),
  );

  return (workspace) =>
    byKey.get(repositoryKey(workspace.repoUrl, workspace.branch)) ??
    byUrl.get(workspace.repoUrl) ??
    null;
}

export type RepoWorkspaces = GitPrepareResult['repoWorkspaces'];