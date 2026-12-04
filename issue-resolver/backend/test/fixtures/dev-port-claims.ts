import { randomUUID } from 'node:crypto';
import type { Db } from '../../src/db/client';
import { issues } from '../../src/db/schema';
import {
  isDevPortFree,
  PORT_RANGE_END,
  PORT_RANGE_START,
} from '../../src/port-allocator';

export async function firstFreePortInWindow(): Promise<number | null> {
  for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port += 1) {
    if (await isDevPortFree(port)) return port;
  }
  return null;
}

export function seedForeignPortClaim(db: Db, port: number): string {
  const issueId = randomUUID();
  const now = new Date().toISOString();

  db.insert(issues)
    .values({
      id: issueId,
      title: 'Задача, заявившая порт',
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
