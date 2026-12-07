import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isSameRepository } from '@issue-resolver/shared';
import { repoName } from './paths';

const MAX_DEPTH = 3;
const MAX_DIRS = 400;
const SKIP_DIRS = ['node_modules'];

export const CheckoutState = Object.freeze({
  ready: 'ready',
  incomplete: 'incomplete',
  absent: 'absent',
} as const);
export type CheckoutState = (typeof CheckoutState)[keyof typeof CheckoutState];

export type Checkout =
  | { state: typeof CheckoutState.ready; dir: string }
  | { state: typeof CheckoutState.incomplete; dir: string }
  | { state: typeof CheckoutState.absent; dir: null };

export interface WorkingRepository {
  repository_url: string;
  bootstrap_enabled?: boolean;
  create_mr?: boolean;
}

interface CheckoutLookup {
  findCheckoutFor(repo: WorkingRepository): Checkout;
}

export function createCheckoutLookup(workspaceDir: string): CheckoutLookup {
  let scanned: DiscoveredClone[] | null = null;

  const scan = (): DiscoveredClone[] => {
    if (scanned === null) scanned = walkCheckouts(workspaceDir);
    return scanned;
  };

  return {
    findCheckoutFor(repo) {
      const needFull = needsFullCheckout(repo);
      const canonicalDir = join(workspaceDir, repoName(repo.repository_url));
      const canonical = cloneMarkersOf(canonicalDir);

      if (canonical !== null && (!needFull || !isIncomplete(canonical))) {
        return { state: CheckoutState.ready, dir: canonicalDir };
      }

      const clones = scan().filter((clone) =>
        isSameRepository(clone.originUrl, repo.repository_url),
      );
      const complete = clones.find((clone) => !clone.incomplete);

      if (complete !== undefined) {
        return { state: CheckoutState.ready, dir: complete.dir };
      }
      if (canonical !== null) {
        return { state: CheckoutState.incomplete, dir: canonicalDir };
      }
      if (clones.length > 0) {
        return needFull
          ? { state: CheckoutState.incomplete, dir: clones[0].dir }
          : { state: CheckoutState.ready, dir: clones[0].dir };
      }

      return { state: CheckoutState.absent, dir: null };
    },
  };
}

export function findCheckoutFor(
  workspaceDir: string,
  repo: WorkingRepository,
): Checkout {
  return createCheckoutLookup(workspaceDir).findCheckoutFor(repo);
}

function needsFullCheckout(repo: WorkingRepository): boolean {
  return repo.bootstrap_enabled !== false || repo.create_mr === true;
}

export function isIncompleteClone(repoDir: string): boolean {
  return isIncomplete(cloneMarkersOf(repoDir));
}

function isIncomplete(markers: CloneMarkers | null): boolean {
  return markers !== null && (markers.shallow || markers.partial);
}

interface DiscoveredClone {
  dir: string;
  originUrl: string;
  incomplete: boolean;
}

export interface CloneMarkers {
  originUrl: string | null;
  shallow: boolean;
  partial: boolean;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function gitDirOf(repoDir: string): string | null {
  const working = join(repoDir, '.git');
  if (isDirectory(working)) return working;
  if (existsSync(join(repoDir, 'HEAD')) && isDirectory(join(repoDir, 'objects'))) {
    return repoDir;
  }
  return null;
}

function originFieldFromConfig(config: string, field: string): string | null {
  let insideOrigin = false;
  for (const line of config.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      insideOrigin = /^\[remote\s+"origin"\s*\]$/i.test(trimmed);
      continue;
    }
    if (!insideOrigin) continue;
    const value = new RegExp(`^${field}\\s*=\\s*(.+)$`, 'i').exec(trimmed)?.[1];
    if (value) return value.trim();
  }
  return null;
}

const SHALLOW_MARKER_FILE = 'shallow';
export const PARTIAL_FILTER_KEY = 'partialclonefilter';
export const PARTIAL_PROMISOR_KEY = 'promisor';

function inspectGitDir(gitDir: string): CloneMarkers {
  const shallow = existsSync(join(gitDir, SHALLOW_MARKER_FILE));
  let config = '';
  try {
    config = readFileSync(join(gitDir, 'config'), 'utf-8');
  } catch {
    return { originUrl: null, shallow, partial: false };
  }
  const partial =
    originFieldFromConfig(config, PARTIAL_FILTER_KEY) !== null ||
    originFieldFromConfig(config, PARTIAL_PROMISOR_KEY) !== null;
  return {
    originUrl: originFieldFromConfig(config, 'url'),
    shallow,
    partial,
  };
}

export function cloneMarkersOf(repoDir: string): CloneMarkers | null {
  const gitDir = gitDirOf(repoDir);
  return gitDir === null ? null : inspectGitDir(gitDir);
}

function childDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => !name.startsWith('.') && !SKIP_DIRS.includes(name))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function walkCheckouts(workspaceDir: string): DiscoveredClone[] {
  const queue: Array<{ dir: string; depth: number }> = childDirs(workspaceDir).map((dir) => ({
    dir,
    depth: 1,
  }));
  const results: DiscoveredClone[] = [];
  let seen = 0;

  while (queue.length > 0 && seen < MAX_DIRS) {
    const step = queue.shift();
    if (step === undefined) continue;
    seen += 1;
    const markers = cloneMarkersOf(step.dir);
    if (markers !== null && markers.originUrl !== null) {
      results.push({
        dir: step.dir,
        originUrl: markers.originUrl,
        incomplete: isIncomplete(markers),
      });
    }
    if (step.depth < MAX_DEPTH) {
      queue.push(
        ...childDirs(step.dir).map((dir) => ({ dir, depth: step.depth + 1 })),
      );
    }
  }

  return results;
}

