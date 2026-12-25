import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/client';
import { getRetroRun } from '../repositories/retro-runs.repo';
import { findSessionFile } from '../pi/session-file';
import { RETRO_SCOPE_ID, retroSessionsRoot } from '../retro/config';
import { notFound } from './params';
import { sendSessionNdjson } from './session-ndjson';

const ROUTE_PATH = '/issue-resolver/api/v1/retro';

export async function retroSessionRoutes(
  app: FastifyInstance,
  db: Db,
): Promise<void> {
  app.get<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/session`,
    async (request, reply) => {
      const run = getRetroRun(db, request.params.id);
      if (!run) return notFound(reply, 'retro run not found');

      const located = await findSessionFile({
        issueId: RETRO_SCOPE_ID,
        sessionId: run.id,
        sessionDir: join(retroSessionsRoot(), 'retro'),
      });
      if (!located) return notFound(reply, 'session file not found');

      return sendSessionNdjson(reply, located);
    },
  );
}
