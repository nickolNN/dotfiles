import { commitAndPush } from './commit-push';
import { startDevServer } from './run-instructions';
import { readChangeDigests } from './digest';
import {
  createGitContext,
  defaultGitExecFile,
  type GitContext,
  type GitExecFile,
} from './exec';
import { installDependencies } from './install';
import { DEFAULT_ORIGINALS_ROOT } from './paths';
import { prepareRepos } from './prepare';
import { devServerTimeoutMs, gitCloneTimeoutMs, gitTimeoutMs } from './timeouts';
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

export class GitCliService implements GitService {
  private readonly ctx: GitContext;

  constructor(
    private readonly originalsRoot = DEFAULT_ORIGINALS_ROOT,
    exec: GitExecFile = defaultGitExecFile,
    timeoutMs: number = gitTimeoutMs(),
    private readonly devServerTimeout: number = devServerTimeoutMs(),
    transferTimeoutMs: number = gitCloneTimeoutMs(),
  ) {
    this.ctx = createGitContext(exec, timeoutMs, transferTimeoutMs);
  }

  prepare(input: GitPrepareInput): Promise<GitPrepareResult> {
    return prepareRepos(this.ctx, this.originalsRoot, input);
  }

  installDependencies(
    repoPaths: string[],
    onRepoProgress?: InstallProgressReporter,
  ): Promise<void> {
    return installDependencies(this.ctx, repoPaths, onRepoProgress);
  }

  commitAndPush(input: GitCommitInput): Promise<GitCommitResult> {
    return commitAndPush(this.ctx, input);
  }

  changeDigest(repoPaths: string[]): Promise<RepoChangeDigest[]> {
    return readChangeDigests(this.ctx, repoPaths);
  }

  async trackedChanges(repoPaths: string[]): Promise<TrackedChanges[]> {
    return Promise.all(
      repoPaths.map(async (repoPath) => {
        const status = await this.ctx.git([
          '-C',
          repoPath,
          'status',
          '--porcelain=v1',
          '-uno',
        ]);
        return {
          repoPath,
          files: status
            .split('\n')
            .map((line) => line.trimEnd())
            .filter((line) => line.length > 0)
            .map((line) => line.slice(3)),
        };
      }),
    );
  }

  startDevServer(
    repoPath: string,
    instructions: string | null,
  ): Promise<DevServerStartResult> {
    return startDevServer(repoPath, instructions, this.devServerTimeout);
  }
}