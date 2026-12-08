import { SESSION_STALE_MS } from '@issue-resolver/shared';
import { createActiveRunWatch } from '../util/active-runs';

const prepareWatch = createActiveRunWatch(SESSION_STALE_MS);

export function isWorkspacePreparing(issueId: string): boolean {
  const seenAt = prepareWatch.seenAt(issueId);
  if (seenAt === null) return false;
  if (prepareWatch.has(issueId)) return true;
  console.error('prepare claim expired: no workspace progress within the stale window', {
    issueId,
    seenAt,
    staleMs: SESSION_STALE_MS,
  });
  return false;
}

export function claimWorkspacePrepare(issueId: string): () => void {
  prepareWatch.add(issueId);
  return () => prepareWatch.delete(issueId);
}

export function touchWorkspacePrepare(issueId: string): void {
  prepareWatch.touch(issueId);
}

export function releaseWorkspacePrepare(issueId: string): void {
  prepareWatch.delete(issueId);
}
