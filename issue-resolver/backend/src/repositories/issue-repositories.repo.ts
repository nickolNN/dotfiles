import { and, eq } from 'drizzle-orm';
import { RunInstructionsStatus } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { issueRepositories, repositories } from '../db/schema';
import { nowIso } from '../db/rows';

export interface IssueRepositorySelection {
  id: string;
  repository_url: string;
  base_branch: string;
  default_branch?: string | null;
  create_mr: boolean;
  bootstrap_enabled: boolean;
  dev_server: boolean;
}

export function listIssueRepositories(
  db: Db,
  issueId: string,
): IssueRepositorySelection[] {
  const defaultByUrl = new Map<string, string | null>();
  for (const row of db
    .select({
      clone_url: repositories.clone_url,
      url: repositories.url,
      default_branch: repositories.default_branch,
    })
    .from(repositories)
    .all()) {
    for (const key of [row.clone_url, row.url]) {
      if (key) defaultByUrl.set(key, row.default_branch);
    }
  }
  return db
    .select()
    .from(issueRepositories)
    .where(eq(issueRepositories.issue_id, issueId))
    .all()
    .map((repository) => ({
      id: repository.id,
      repository_url: repository.repository_url,
      base_branch: repository.branch_name,
      default_branch: defaultByUrl.get(repository.repository_url) ?? null,
      create_mr: !!repository.create_mr,
      bootstrap_enabled: repository.bootstrap_enabled ?? true,
      dev_server: repository.dev_server,
    }));
}

export function setDevServerExclusive(
  db: Db,
  issueId: string,
  rowId: string | null,
  now: string,
): void {
  db.update(issueRepositories)
    .set({ dev_server: false, updated_at: now })
    .where(
      and(
        eq(issueRepositories.issue_id, issueId),
        eq(issueRepositories.dev_server, true),
      ),
    )
    .run();

  if (rowId === null) {
    return;
  }

  const selected = db
    .update(issueRepositories)
    .set({ dev_server: true, updated_at: now })
    .where(
      and(
        eq(issueRepositories.issue_id, issueId),
        eq(issueRepositories.id, rowId),
      ),
    )
    .run();

  if (selected.changes === 0) {
    throw new Error(`issue repository not found: ${rowId}`);
  }
}

export interface IssueRepositoryInstructions {
  repository_url: string;
  run_instructions: string | null;
  run_instructions_status: RunInstructionsStatus;
}

export function getIssueRepositoryInstructions(
  db: Db,
  issueRepositoryId: string,
): IssueRepositoryInstructions | undefined {
  const row = db
    .select()
    .from(issueRepositories)
    .where(eq(issueRepositories.id, issueRepositoryId))
    .get();
  if (!row) return undefined;
  return {
    repository_url: row.repository_url,
    run_instructions: row.run_instructions,
    run_instructions_status:
      row.run_instructions_status ?? RunInstructionsStatus.unknown,
  };
}

export function setIssueRepositoryRunInstructions(
  db: Db,
  issueRepositoryId: string,
  patch: {
    instructions: string | null;
    status: RunInstructionsStatus;
  },
): boolean {
  const changed = db
    .update(issueRepositories)
    .set({
      run_instructions: patch.instructions,
      run_instructions_status: patch.status,
      updated_at: nowIso(),
    })
    .where(eq(issueRepositories.id, issueRepositoryId))
    .run();
  return changed.changes > 0;
}
