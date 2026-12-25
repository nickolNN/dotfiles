import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import type { SessionQuestionEvent } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { nowIso } from '../db/rows';
import { stepQuestions } from '../db/schema';

export type StepQuestionEvent = SessionQuestionEvent;

export function recordStepQuestion(
  db: Db,
  stepRunId: string,
  iterationId: string | null,
  event: StepQuestionEvent,
): void {
  db.insert(stepQuestions)
    .values({
      id: randomUUID(),
      step_run_id: stepRunId,
      iteration_id: iterationId,
      question_id: event.id,
      method: event.method,
      title: event.title,
      message: event.message ?? null,
      options: event.options ?? null,
      placeholder: event.placeholder ?? null,
      prefill: event.prefill ?? null,
      created_at: nowIso(),
    })
    .onConflictDoNothing({
      target: [stepQuestions.step_run_id, stepQuestions.question_id],
    })
    .run();
}

function toQuestionEvent(
  row: typeof stepQuestions.$inferSelect,
): StepQuestionEvent {
  return {
    type: 'question',
    id: row.question_id,
    method: row.method,
    title: row.title,
    ...(row.message !== null ? { message: row.message } : {}),
    ...(row.options !== null ? { options: row.options } : {}),
    ...(row.placeholder !== null ? { placeholder: row.placeholder } : {}),
    ...(row.prefill !== null ? { prefill: row.prefill } : {}),
  };
}

export function listStepQuestions(
  db: Db,
  iterationId: string,
): Map<string, StepQuestionEvent[]> {
  const rows = db
    .select()
    .from(stepQuestions)
    .where(eq(stepQuestions.iteration_id, iterationId))
    .orderBy(asc(stepQuestions.created_at), asc(sql`rowid`))
    .all();
  const byRun = new Map<string, StepQuestionEvent[]>();
  for (const row of rows) {
    const list = byRun.get(row.step_run_id) ?? [];
    list.push(toQuestionEvent(row));
    byRun.set(row.step_run_id, list);
  }
  return byRun;
}

export function listStepQuestionsForRun(
  db: Db,
  stepRunId: string,
): StepQuestionEvent[] {
  return db
    .select()
    .from(stepQuestions)
    .where(eq(stepQuestions.step_run_id, stepRunId))
    .orderBy(asc(stepQuestions.created_at), asc(sql`rowid`))
    .all()
    .map(toQuestionEvent);
}