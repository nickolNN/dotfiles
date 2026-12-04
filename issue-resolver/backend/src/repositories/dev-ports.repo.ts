import { and, isNotNull, ne } from 'drizzle-orm';
import type { Db } from '../db/client';
import { issues } from '../db/schema';

export function listClaimedDevPorts(db: Db, excludeIssueId: string): number[] {
  return db
    .select({ port: issues.dev_server_port })
    .from(issues)
    .where(
      and(isNotNull(issues.dev_server_port), ne(issues.id, excludeIssueId)),
    )
    .all()
    .flatMap((row) => (row.port === null ? [] : [row.port]));
}
