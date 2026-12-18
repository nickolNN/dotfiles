import { and, desc, eq } from 'drizzle-orm';
import { TaskStatus } from '@issue-resolver/shared';
import type { ThinkingLevel } from '@issue-resolver/shared';
import { issues, iterations } from '../db/schema';
import type { Db } from '../db/client';

export function managerModelFor(
  db: Db,
  issueId: string,
  iterationId?: string,
): string | undefined {
  const issue = db
    .select({ step_models: issues.step_models })
    .from(issues)
    .where(eq(issues.id, issueId))
    .get();
  const explicit = issue?.step_models?.manager;
  if (explicit) return explicit;

  const iteration = iterationId
    ? db
        .select({
          model: iterations.model,
          step_models: iterations.step_models,
        })
        .from(iterations)
        .where(eq(iterations.id, iterationId))
        .get()
    : db
        .select({
          model: iterations.model,
          step_models: iterations.step_models,
        })
        .from(iterations)
        .where(
          and(
            eq(iterations.issue_id, issueId),
            eq(iterations.status, TaskStatus.completed),
          ),
        )
        .orderBy(desc(iterations.number))
        .get();
  return iteration?.step_models?.manager ?? iteration?.model ?? undefined;
}

export function managerThinkingLevelFor(
  db: Db,
  issueId: string,
  iterationId?: string,
): ThinkingLevel | undefined {
  const issue = db
    .select({ step_thinking_levels: issues.step_thinking_levels })
    .from(issues)
    .where(eq(issues.id, issueId))
    .get();
  const explicit = issue?.step_thinking_levels?.manager;
  if (explicit) return explicit;

  const iteration = iterationId
    ? db
        .select({ step_thinking_levels: iterations.step_thinking_levels })
        .from(iterations)
        .where(eq(iterations.id, iterationId))
        .get()
    : db
        .select({ step_thinking_levels: iterations.step_thinking_levels })
        .from(iterations)
        .where(
          and(
            eq(iterations.issue_id, issueId),
            eq(iterations.status, TaskStatus.completed),
          ),
        )
        .orderBy(desc(iterations.number))
        .get();
  return iteration?.step_thinking_levels?.manager;
}
