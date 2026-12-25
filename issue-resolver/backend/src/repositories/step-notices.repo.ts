import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import type { SessionNoticeEvent } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { nowIso } from '../db/rows';
import { stepNotices } from '../db/schema';

export type StepNoticeEvent = SessionNoticeEvent;

export function recordStepNotice(
  db: Db,
  stepRunId: string,
  event: StepNoticeEvent,
): void {
  db.insert(stepNotices)
    .values({
      id: randomUUID(),
      step_run_id: stepRunId,
      level: event.level,
      reason: event.reason ?? null,
      message: event.message,
      created_at: nowIso(),
    })
    .run();
}

export function listStepNotices(db: Db, stepRunId: string): StepNoticeEvent[] {
  return db
    .select()
    .from(stepNotices)
    .where(eq(stepNotices.step_run_id, stepRunId))
    .orderBy(asc(stepNotices.created_at), asc(sql`rowid`))
    .all()
    .map((row) => ({
      type: 'notice',
      level: row.level,
      message: row.message,
      ...(row.reason !== null ? { reason: row.reason } : {}),
    }));
}