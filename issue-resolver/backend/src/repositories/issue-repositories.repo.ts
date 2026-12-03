import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { issueRepositories } from '../db/schema';

export interface IssueRepositorySelection {
  repository_url: string;
  base_branch: string;
  create_mr: boolean;
  bootstrap_enabled: boolean;
  dev_server: boolean;
}

export function listIssueRepositories(
  db: Db,
  issueId: string,
): IssueRepositorySelection[] {
  return db
    .select()
    .from(issueRepositories)
    .where(eq(issueRepositories.issue_id, issueId))
    .all()
    .map((repository) => ({
      repository_url: repository.repository_url,
      base_branch: repository.branch_name,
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
