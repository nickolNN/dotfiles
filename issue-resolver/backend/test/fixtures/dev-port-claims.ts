import { randomUUID } from 'node:crypto';
import type { Db } from '../../src/db/client';
import { issues } from '../../src/db/schema';

export function seedForeignPortClaim(
  db: Db,
  port: number,
  title = 'Задача, заявившая порт',
): string {
  const issueId = randomUUID();
  const now = new Date().toISOString();

  db.insert(issues)
    .values({
      id: issueId,
      title,
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: now,
      updated_at: now,
      dev_server_port: port,
      dev_server_pid: null,
    })
    .run();

  return issueId;
}
