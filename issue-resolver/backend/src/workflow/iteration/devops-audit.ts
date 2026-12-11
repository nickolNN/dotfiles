import type { GitService } from '../../git/types';
import { repoName } from '../../git/paths';

export async function auditDevopsSources(
  git: GitService,
  repoWorkspaces: { repoUrl: string; path: string }[],
): Promise<string[]> {
  if (repoWorkspaces.length === 0) return [];
  const tracked = await git.trackedChanges(repoWorkspaces.map((w) => w.path));
  return tracked
    .filter((entry) => entry.files.length > 0)
    .map(
      (entry) =>
        `devops изменил исходники репозитория ${repoName(entry.repoPath)}: ${entry.files.join(', ')}`,
    );
}
