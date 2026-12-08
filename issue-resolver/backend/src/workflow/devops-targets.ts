import { relative } from 'node:path';
import { extractRepoNameFromUrl } from '@issue-resolver/shared';
import { CheckoutState, findCheckoutFor } from '../git/checkout';
import type { DevOpsRunRepos } from './devops-session';

export interface DevopsTarget {
  repo: DevOpsRunRepos;
  name: string;
  dir: string;
}

export interface DevopsTargetResolution {
  targets: DevOpsRunRepos[];
  present: DevopsTarget[];
  problems: string[];
}

const MISSING_CLONE_REASON = 'клон отсутствует';
const INCOMPLETE_CLONE_REASON = 'клон неполный (shallow/blobless)';

function problemLine(names: string[], reason: string): string | null {
  return names.length === 0 ? null : `${reason}: ${names.join(', ')}`;
}

export function resolveDevopsTargets(
  hostDir: string,
  repositories: DevOpsRunRepos[],
): DevopsTargetResolution {
  const targets = repositories.filter(
    (repo) => repo.bootstrap_enabled !== false,
  );
  const present: DevopsTarget[] = [];
  const missing: string[] = [];
  const incomplete: string[] = [];

  for (const repo of targets) {
    const name = extractRepoNameFromUrl(repo.repository_url);
    const checkout = findCheckoutFor(hostDir, repo);
    if (checkout.state === CheckoutState.absent) {
      missing.push(name);
      continue;
    }
    if (checkout.state === CheckoutState.incomplete) {
      incomplete.push(name);
      continue;
    }
    present.push({ repo, name, dir: relative(hostDir, checkout.dir) });
  }

  return {
    targets,
    present,
    problems: [
      problemLine(missing, MISSING_CLONE_REASON),
      problemLine(incomplete, INCOMPLETE_CLONE_REASON),
    ].filter((line): line is string => line !== null),
  };
}
