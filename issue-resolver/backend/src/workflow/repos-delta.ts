import type { WorkingRepository } from '../git/checkout';

export interface RepositoryRow extends WorkingRepository {
  id: string;
  base_branch: string;
  bootstrap_enabled: boolean;
  dev_server: boolean;
}

export interface ReposDelta {
  empty: boolean;
  clone: RepositoryRow[];
  install: RepositoryRow[];
  devops: RepositoryRow[];
  artifactsOnly: RepositoryRow[];
  entryBefore: string | null;
  entryAfter: string | null;
  entryChanged: boolean;
  stopDevServer: boolean;
  stoppedUrls: string[];
}

export function repositoriesDelta(
  before: RepositoryRow[],
  after: RepositoryRow[],
): ReposDelta {
  const urlOf = (row: RepositoryRow): string => row.repository_url;
  const beforeUrls = new Set(before.map(urlOf));
  const afterUrls = new Set(after.map(urlOf));
  const beforeByUrl = new Map(before.map((row) => [urlOf(row), row]));
  const afterByUrl = new Map(after.map((row) => [urlOf(row), row]));

  const added = after.filter((row) => !beforeUrls.has(urlOf(row)));
  const removed = before.filter((row) => !afterUrls.has(urlOf(row)));
  const branchChanged = after.filter((row) => {
    const previous = beforeByUrl.get(urlOf(row));
    return previous !== undefined && previous.base_branch !== row.base_branch;
  });
  const bootstrapEnabled = after.filter((row) => {
    const previous = beforeByUrl.get(urlOf(row));
    return (
      previous !== undefined && !previous.bootstrap_enabled && row.bootstrap_enabled
    );
  });
  const bootstrapDisabled = before.filter((row) => {
    const next = afterByUrl.get(urlOf(row));
    return next !== undefined && row.bootstrap_enabled && !next.bootstrap_enabled;
  });

  const previousEntry = before.find((row) => row.dev_server);
  const entryBefore = previousEntry?.repository_url ?? null;
  const entryAfter = after.find((row) => row.dev_server)?.repository_url ?? null;
  const entryRow = entryAfter === null ? undefined : afterByUrl.get(entryAfter);
  const entryChanged = entryBefore !== entryAfter;

  const devops = dedupeRows([
    ...added,
    ...branchChanged,
    ...bootstrapEnabled,
    ...(entryChanged && entryRow !== undefined ? [entryRow] : []),
  ]).filter((row) => row.bootstrap_enabled);

  const install = dedupeRows([...added, ...bootstrapEnabled]).filter(
    (row) => row.bootstrap_enabled,
  );

  const changed =
    added.length +
    removed.length +
    branchChanged.length +
    bootstrapEnabled.length +
    bootstrapDisabled.length +
    (entryChanged ? 1 : 0);

  return {
    empty: changed === 0,
    clone: added,
    install,
    devops,
    artifactsOnly: dedupeRows([...removed, ...bootstrapDisabled]),
    entryBefore,
    entryAfter,
    entryChanged,
    stopDevServer:
      entryChanged || devops.some((r) => r.repository_url === entryAfter),
    stoppedUrls: dedupeRows([
      ...(previousEntry === undefined ? [] : [previousEntry]),
      ...removed,
    ]).map(urlOf),
  };
}

export function dedupeRows(rows: RepositoryRow[]): RepositoryRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.repository_url)) return false;
    seen.add(row.repository_url);
    return true;
  });
}
