import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SESSION_HEARTBEAT_MS,
  WorkspaceProgressStatus,
} from '@issue-resolver/shared';
import { CheckoutState, createCheckoutLookup } from './checkout';
import {
  applyCheckoutHygiene,
  completeClone,
} from './repair-checkout';
import type { GitContext } from './exec';
import { gitCachePath, repoName } from './paths';
import type { GitPrepareInput, GitPrepareResult } from './types';

export async function prepareRepos(
  ctx: GitContext,
  originalsRoot: string,
  input: GitPrepareInput,
): Promise<GitPrepareResult> {
  await mkdir(input.workspacePath, { recursive: true });
  const lookup = createCheckoutLookup(input.workspacePath);
  const repoWorkspaces: GitPrepareResult['repoWorkspaces'] = [];

  for (const repo of input.repositories) {
    const repoUrl = repo.repository_url;
    const baseBranch = repo.base_branch;
    input.onRepoProgress?.(repoUrl, WorkspaceProgressStatus.running);

    const checkout = lookup.findCheckoutFor(repo);
    if (checkout.state === CheckoutState.ready) {
      await applyCheckoutHygiene(ctx, checkout.dir);
      repoWorkspaces.push({ repoUrl, path: checkout.dir, branch: baseBranch });
      input.onRepoProgress?.(repoUrl, WorkspaceProgressStatus.done);
      continue;
    }

    const repoPath = join(input.workspacePath, repoName(repoUrl));
    const targetWasEmpty =
      !existsSync(repoPath) || readdirSync(repoPath).length === 0;

    const heartbeat = setInterval(() => {
      input.onRepoProgress?.(repoUrl, WorkspaceProgressStatus.running);
    }, SESSION_HEARTBEAT_MS);
    heartbeat.unref?.();

    try {
      if (
        checkout.state === CheckoutState.incomplete &&
        checkout.dir === repoPath
      ) {
        await completeClone(ctx, repoPath, repoUrl);
      } else {
        await cloneFromCache(
          ctx,
          originalsRoot,
          repoUrl,
          repoPath,
          baseBranch,
        );
      }

      repoWorkspaces.push({ repoUrl, path: repoPath, branch: baseBranch });
      input.onRepoProgress?.(repoUrl, WorkspaceProgressStatus.done);
    } catch (error) {
      if (targetWasEmpty) {
        await rm(repoPath, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  return { repoWorkspaces };
}

async function cloneFromCache(
  ctx: GitContext,
  originalsRoot: string,
  repoUrl: string,
  repoPath: string,
  baseBranch: string,
): Promise<void> {
  const cachePath = gitCachePath(originalsRoot, repoUrl);

  if (!existsSync(cachePath)) {
    await mkdir(originalsRoot, { recursive: true });
    await ctx.transfer(['clone', '--bare', repoUrl, cachePath]);
  } else {
    await ctx
      .transfer([
        '-C',
        cachePath,
        'fetch',
        '--prune',
        'origin',
        '+refs/heads/*:refs/heads/*',
      ])
      .catch(() => undefined);
  }

  await ctx.transfer(['clone', '--branch', baseBranch, cachePath, repoPath]);
  await ctx.git(['-C', repoPath, 'remote', 'set-url', 'origin', repoUrl]);
  await applyCheckoutHygiene(ctx, repoPath);
  await ctx.transfer([
    '-C',
    repoPath,
    'pull',
    '--ff-only',
    'origin',
    baseBranch,
  ]);
}
