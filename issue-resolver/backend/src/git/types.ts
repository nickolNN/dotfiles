import type { WorkspaceProgressStatus } from '@issue-resolver/shared';
import type { WorkingRepository } from './checkout';

export interface RepoToPrepare extends WorkingRepository {
  base_branch: string;
}

export interface GitPrepareInput {
  repositories: RepoToPrepare[];
  workspacePath: string;
  onRepoProgress?: (
    repoUrl: string,
    status: WorkspaceProgressStatus,
  ) => void;
}

export interface GitPrepareResult {
  repoWorkspaces: { repoUrl: string; path: string; branch: string }[];
}

export type InstallProgressReporter = (
  repoPath: string,
  status: WorkspaceProgressStatus,
) => void;

export interface GitCommitInput {
  repoPath: string;
  branchName: string;
  commitMessage: string;
  squashBase?: string;
}

export interface GitCommitResult {
  pushed: boolean;
  branchName: string;
}

export interface DevServerStartResult {
  port: number | null;
  message?: string;
}

export interface RepoChangeDigest {
  repoPath: string;
  changedFiles: string[];
  diffSummary: string;
  omittedFiles: number;
}

export interface TrackedChanges {
  repoPath: string;
  files: string[];
}

export interface GitService {
  prepare(input: GitPrepareInput): Promise<GitPrepareResult>;
  trackedChanges(repoPaths: string[]): Promise<TrackedChanges[]>;
  installDependencies(
    repoPaths: string[],
    onRepoProgress?: InstallProgressReporter,
  ): Promise<void>;
  commitAndPush(input: GitCommitInput): Promise<GitCommitResult>;
  changeDigest(repoPaths: string[]): Promise<RepoChangeDigest[]>;
  startDevServer(
    repoPath: string,
    instructions: string | null,
  ): Promise<DevServerStartResult>;
}