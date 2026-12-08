import {
  cloneMarkersOf,
  isIncompleteClone,
  PARTIAL_FILTER_KEY,
  PARTIAL_PROMISOR_KEY,
} from './checkout';
import type { GitContext } from './exec';
import { repoName, rmIndexLock } from './paths';

export async function completeClone(
  ctx: GitContext,
  repoPath: string,
  repoUrl: string,
): Promise<void> {
  const markers = cloneMarkersOf(repoPath);
  if (markers === null) return;

  await ctx.git(['-C', repoPath, 'remote', 'set-url', 'origin', repoUrl]);

  if (markers.shallow) {
    await ctx.transfer(['-C', repoPath, 'fetch', '--unshallow', 'origin']);
  }

  if (markers.partial) {
    await ctx.git([
      '-C',
      repoPath,
      'config',
      '--unset',
      `remote.origin.${PARTIAL_FILTER_KEY}`,
    ]);
    await ctx.git([
      '-C',
      repoPath,
      'config',
      '--unset',
      `remote.origin.${PARTIAL_PROMISOR_KEY}`,
    ]);
    await ctx.transfer(['-C', repoPath, 'fetch', '--refetch', 'origin']);
  }

  await applyCheckoutHygiene(ctx, repoPath);

  if (isIncompleteClone(repoPath)) {
    throw new Error(
      `полный клон не получен: ${repoName(repoUrl)} остался shallow/blobless`,
    );
  }
}

export async function applyCheckoutHygiene(
  ctx: GitContext,
  repoPath: string,
): Promise<void> {
  try {
    await ctx.git(['-C', repoPath, 'config', 'core.longpaths', 'true']);
    await rmIndexLock(repoPath);
  } catch (error) {
    console.error('checkout hygiene failed', { repoPath, error });
  }
}
