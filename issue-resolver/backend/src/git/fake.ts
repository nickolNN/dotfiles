import { WorkspaceProgressStatus } from '@issue-resolver/shared';
import { repoName } from './paths';
import { PendingFailure } from '../util/pending-failure';
import type {
  DevServerStartResult,
  GitCommitInput,
  GitCommitResult,
  GitPrepareInput,
  GitPrepareResult,
  GitService,
  InstallProgressReporter,
  RepoChangeDigest,
  TrackedChanges,
} from './types';

export class FakeGitService extends PendingFailure implements GitService {
  readonly prepares: GitPrepareInput[] = [];
  readonly commits: GitCommitInput[] = [];
  readonly dependenciesInstalled: string[][] = [];
  readonly installsReported: (InstallProgressReporter | null)[] = [];
  readonly devServersStarted: { repoPath: string; instructions: string | null }[] =
    [];
  devServerResult: DevServerStartResult = { port: 5173 };

  async prepare(input: GitPrepareInput): Promise<GitPrepareResult> {
    this.throwIfPending();
    this.prepares.push(input);
    return {
      repoWorkspaces: input.repositories.map((repo) => {
        input.onRepoProgress?.(repo.repository_url, WorkspaceProgressStatus.running);
        input.onRepoProgress?.(repo.repository_url, WorkspaceProgressStatus.done);
        return {
          repoUrl: repo.repository_url,
          path: `${input.workspacePath}/${repoName(repo.repository_url)}`,
          branch: repo.base_branch,
        };
      }),
    };
  }

  async installDependencies(
    repoPaths: string[],
    onRepoProgress?: InstallProgressReporter,
  ): Promise<void> {
    this.throwIfPending();
    this.dependenciesInstalled.push([...repoPaths]);
    this.installsReported.push(onRepoProgress ?? null);
  }

  async startDevServer(
    repoPath: string,
    instructions: string | null,
  ): Promise<DevServerStartResult> {
    this.throwIfPending();
    this.devServersStarted.push({ repoPath, instructions });
    return this.devServerResult;
  }

  async commitAndPush(input: GitCommitInput): Promise<GitCommitResult> {
    this.throwIfPending();
    this.commits.push(input);
    return { pushed: true, branchName: input.branchName };
  }

  trackedChangesByPath: Record<string, string[]> = {};
  readonly trackedCalls: string[][] = [];

  async trackedChanges(repoPaths: string[]): Promise<TrackedChanges[]> {
    this.throwIfPending();
    this.trackedCalls.push([...repoPaths]);
    return repoPaths.map((repoPath) => ({
      repoPath,
      files: this.trackedChangesByPath[repoPath] ?? [],
    }));
  }

  changeDigests: RepoChangeDigest[] = [];
  readonly digestCalls: string[][] = [];
  private digestError: Error | null = null;

  failDigestWith(err: Error): void {
    this.digestError = err;
  }

  async changeDigest(repoPaths: string[]): Promise<RepoChangeDigest[]> {
    this.digestCalls.push([...repoPaths]);
    if (this.digestError) {
      const error = this.digestError;
      this.digestError = null;
      throw error;
    }
    return repoPaths.map(
      (repoPath, index) =>
        this.changeDigests[index] ?? {
          repoPath,
          changedFiles: [],
          diffSummary: '',
          omittedFiles: 0,
        },
    );
  }
}