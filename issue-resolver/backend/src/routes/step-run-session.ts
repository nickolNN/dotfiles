import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/client';
import { stepRuns } from '../db/schema';
import { findSessionFile } from '../pi/session-file';
import { notFound } from './params';
import { sendSessionNdjson } from './session-ndjson';

const ROUTE_PATH = '/issue-resolver/api/v1/step-runs';

export async function stepRunSessionRoutes(
  app: FastifyInstance,
  db: Db,
  workspaceRoot?: string,
): Promise<void> {
  app.get<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/session`,
    async (request, reply) => {
      const row = db
        .select({ issue_id: stepRuns.issue_id, step: stepRuns.step })
        .from(stepRuns)
        .where(eq(stepRuns.id, request.params.id))
        .get();
      if (!row) return notFound(reply, 'step run not found');

      const located =
        (await findSessionFile({
          issueId: row.issue_id,
          stepRunId: request.params.id,
          workspaceRoot,
        })) ??
        (await findSessionFile({
          issueId: row.issue_id,
          sessionId: `issue.${row.issue_id}.${row.step}`,
          workspaceRoot,
        }));
      if (!located) return notFound(reply, 'session file not found');

      return sendSessionNdjson(reply, located);
    },
  );
}
