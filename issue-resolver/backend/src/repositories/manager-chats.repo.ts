import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { managerChats } from '../db/schema';
import type { ManagerChatStatus } from '../db/schema';
import { nowIso } from '../db/rows';

export type ManagerChatRow = typeof managerChats.$inferSelect;

export interface CreateManagerChatInput {
  issueId: string;
  question: string;
  askRunId: string;
  model?: string;
}

export interface FinishManagerChatInput {
  answer: string | null;
  status: ManagerChatStatus;
}

export async function createManagerChat(
  db: Db,
  input: CreateManagerChatInput,
): Promise<ManagerChatRow> {
  const now = nowIso();
  const row: ManagerChatRow = {
    id: randomUUID(),
    issue_id: input.issueId,
    question: input.question,
    answer: null,
    status: 'running',
    ask_run_id: input.askRunId,
    model: input.model ?? null,
    created_at: now,
    updated_at: now,
  };
  db.insert(managerChats).values(row).run();
  return row;
}

export async function finishManagerChat(
  db: Db,
  id: string,
  input: FinishManagerChatInput,
): Promise<void> {
  db.update(managerChats)
    .set({
      answer: input.answer,
      status: input.status,
      updated_at: nowIso(),
    })
    .where(eq(managerChats.id, id))
    .run();
}

export async function listManagerChats(
  db: Db,
  issueId: string,
): Promise<ManagerChatRow[]> {
  return db
    .select()
    .from(managerChats)
    .where(eq(managerChats.issue_id, issueId))
    .orderBy(asc(managerChats.created_at))
    .all();
}

export async function getManagerChat(
  db: Db,
  id: string,
): Promise<ManagerChatRow | null> {
  return (
    db.select().from(managerChats).where(eq(managerChats.id, id)).get() ?? null
  );
}
