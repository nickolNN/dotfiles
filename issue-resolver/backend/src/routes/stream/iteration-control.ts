import type { FastifyInstance } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { isIterationTerminal, PipelineStep, StepRunStatus, TaskStatus } from '@issue-resolver/shared';
import type { Db } from '../../db/client';
import { recordQuestionAnswer } from '../../repositories/question-answers.repo';
import { issues, iterations, stepRuns } from '../../db/schema';
import type { UiResponsePayload } from '../../pi/session-registry';
import type { SseHub } from '../../sse/hub';
import { startNextPendingIteration } from '../../workflow/iteration-queue';
import {
  latestStepRunFailed,
  resumeFailedIteration,
  resumeNeedsInputIteration,
} from '../../workflow/iteration-resume';
import { ITERATIONS_PATH, type StreamDeps } from './contracts';
import { badRequest, conflict, notFound } from '../params';
import { nowIso } from '../../db/rows';
import { findSessionFile } from '../../pi/session-file';
import { sendSessionNdjson } from '../session-ndjson';

function markIterationAborted(
  db: Db,
  hub: SseHub,
  iterationId: string,
): string | null {
  const iteration = db
    .select()
    .from(iterations)
    .where(eq(iterations.id, iterationId))
    .get();
  if (!iteration) return null;
  if (isIterationTerminal(iteration.status)) return iteration.issue_id;

  const now = nowIso();
  db.update(iterations)
    .set({ status: TaskStatus.cancelled, updated_at: now })
    .where(eq(iterations.id, iterationId))
    .run();
  db.update(issues)
    .set({ status: TaskStatus.cancelled, updated_at: now })
    .where(eq(issues.id, iteration.issue_id))
    .run();
  db.update(stepRuns)
    .set({ status: StepRunStatus.aborted, updated_at: now })
    .where(
      and(
        eq(stepRuns.iteration_id, iterationId),
        inArray(stepRuns.status, [
          StepRunStatus.running,
          StepRunStatus.pending,
        ]),
      ),
    )
    .run();

  hub.publish({
    type: 'iteration_status',
    issueId: iteration.issue_id,
    iterationId,
    data: JSON.stringify({
      iterationId,
      status: TaskStatus.cancelled,
      needsInput: false,
    }),
    ts: now,
  });

  return iteration.issue_id;
}

function resumeAnswerText(payload: UiResponsePayload): string {
  if (payload.value !== undefined) return payload.value;
  if (payload.confirmed === true) return 'Подтверждено';
  if (payload.cancelled === true) return 'Отменено';
  return '';
}

export function registerIterationControls(
  app: FastifyInstance,
  { db, hub, control }: StreamDeps,
): void {
  app.post<{ Params: { id: string }; Body: { message?: unknown } }>(
    `${ITERATIONS_PATH}/:id/message`,
    async (request, reply) => {
      const message = request.body?.message;
      if (typeof message !== 'string' || message.trim().length === 0) {
        return badRequest(reply, 'message is required');
      }

      const ok = control.steerByIteration(request.params.id, message);
      if (!ok) {
        return conflict(reply, 'no active step session');
      }
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    `${ITERATIONS_PATH}/:id/abort`,
    async (request) => {
      const ok = control.abortByIteration(request.params.id);
      if (!ok) {
        const issueId = markIterationAborted(db, hub, request.params.id);
        if (issueId) {
          void startNextPendingIteration(db, app.iterationRunDeps, issueId).catch(
            (error) =>
              console.error(
                `[queue] startNextPendingIteration failed for issue ${issueId}`,
                error,
              ),
          );
        }
      }
      return { ok: true };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { fromStep?: unknown; feedback?: unknown };
  }>(`${ITERATIONS_PATH}/:id/resume`, async (request, reply) => {
    const raw = request.body?.fromStep;
    const fromStep =
      typeof raw === 'string' &&
      (Object.values(PipelineStep) as string[]).includes(raw)
        ? (raw as PipelineStep)
        : null;
    if (fromStep === null) {
      return badRequest(reply, 'fromStep must be a pipeline step');
    }
    const feedback =
      typeof request.body?.feedback === 'string' ? request.body.feedback : null;
    const iteration = db
      .select()
      .from(iterations)
      .where(eq(iterations.id, request.params.id))
      .get();
    const resumable =
      iteration &&
      (iteration.status === TaskStatus.failed ||
        iteration.status === TaskStatus.cancelled ||
        (iteration.status === TaskStatus.completed &&
          latestStepRunFailed(db, iteration.id, fromStep))) &&
      db
        .select({ id: issues.id })
        .from(issues)
        .where(eq(issues.id, iteration.issue_id))
        .get();
    if (!resumable) return conflict(reply, 'iteration is not failed');
    void resumeFailedIteration(
      db,
      app.iterationRunDeps,
      request.params.id,
      fromStep,
      feedback,
    ).catch((error) =>
      console.error(
        `[resume] resumeFailedIteration failed for iteration ${request.params.id}`,
        error,
      ),
    );
    return { ok: true };
  });

  app.post<{
    Params: { id: string };
    Body: {
      id?: unknown;
      value?: unknown;
      confirmed?: unknown;
      cancelled?: unknown;
    };
  }>(`${ITERATIONS_PATH}/:id/ui-response`, async (request, reply) => {
    const body = request.body ?? {};
    const questionId = body.id;
    if (typeof questionId !== 'string' || questionId.trim().length === 0) {
      return badRequest(reply, 'id is required');
    }

    const value = typeof body.value === 'string' ? body.value : undefined;
    const confirmed =
      typeof body.confirmed === 'boolean' ? body.confirmed : undefined;
    const cancelled =
      typeof body.cancelled === 'boolean' ? body.cancelled : undefined;
    if (
      value === undefined &&
      confirmed === undefined &&
      cancelled === undefined
    ) {
      return badRequest(reply, 'value, confirmed or cancelled is required');
    }

    const payload: UiResponsePayload = {
      id: questionId,
      ...(value !== undefined ? { value } : {}),
      ...(confirmed !== undefined ? { confirmed } : {}),
      ...(cancelled !== undefined ? { cancelled } : {}),
    };

    const iteration = db
      .select({
        id: iterations.id,
        issue_id: iterations.issue_id,
        status: iterations.status,
      })
      .from(iterations)
      .where(eq(iterations.id, request.params.id))
      .get();
    if (iteration) {
      await recordQuestionAnswer(db, {
        iterationId: request.params.id,
        questionId,
        ...(value !== undefined ? { value } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(cancelled !== undefined ? { cancelled } : {}),
      });
      const responded = control.respondByIteration(request.params.id, payload);
      if (!responded) {
        void resumeNeedsInputIteration(
          db,
          app.iterationRunDeps,
          request.params.id,
          resumeAnswerText(payload),
        ).catch((error) =>
          console.error('[resume] resumeNeedsInputIteration failed', error),
        );
      }
      if (iteration.status === TaskStatus.running) {
        db.update(issues)
          .set({
            status: TaskStatus.running,
            updated_at: nowIso(),
          })
          .where(eq(issues.id, iteration.issue_id))
          .run();
      }
    }
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>(
    `${ITERATIONS_PATH}/:id/agents`,
    async (request, reply) => {
      const iteration = db
        .select({ id: iterations.id })
        .from(iterations)
        .where(eq(iterations.id, request.params.id))
        .get();
      if (!iteration) {
        return notFound(reply, 'iteration not found');
      }
      return control.listAgents(request.params.id);
    },
  );

  app.get<{ Params: { id: string; agentId: string } }>(
    `${ITERATIONS_PATH}/:id/agents/:agentId/session`,
    async (request, reply) => {
      const iteration = db
        .select({ issue_id: iterations.issue_id })
        .from(iterations)
        .where(eq(iterations.id, request.params.id))
        .get();
      if (!iteration) {
        return notFound(reply, 'iteration not found');
      }
      const { agentId } = request.params;
      const located =
        (await findSessionFile({
          issueId: iteration.issue_id,
          sessionId: agentId,
        })) ??
        (await findSessionFile({
          issueId: iteration.issue_id,
          stepRunId: agentId,
        }));
      if (!located) return notFound(reply, 'session file not found');
      return sendSessionNdjson(reply, located);
    },
  );
}