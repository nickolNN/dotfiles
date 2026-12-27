import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { SSEEvent } from '@issue-resolver/shared';
import { issues } from '../../db/schema';
import type { SseListener } from '../../sse/hub';
import { GLOBAL_STREAM_PATH, ISSUES_PATH, ITERATIONS_PATH, type StreamDeps } from './contracts';
import { openSse } from './sse';
import { badRequest, notFound } from '../params';

export const SSE_BACKPRESSURE_LIMITS = {
  graceMs: 120_000,
  maxBufferedBytes: 32 * 1024 * 1024,
};

export function subscribeWithBackpressure(
  request: { raw: IncomingMessage },
  reply: { raw: ServerResponse },
  subscribe: (listener: SseListener) => () => void,
  accept?: (event: SSEEvent) => boolean,
): void {
  const socket = reply.raw;
  let unsubscribe: () => void = () => {};
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearGrace = () => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };
  const detach = () => {
    clearGrace();
    socket.off('drain', clearGrace);
    unsubscribe();
  };
  const disconnect = () => {
    detach();
    socket.destroy();
  };

  unsubscribe = subscribe((event) => {
    if (accept && !accept(event)) return;
    if (socket.destroyed) return;
    const flushed = socket.write(`data: ${JSON.stringify(event)}\n\n`);
    if (socket.writableLength > SSE_BACKPRESSURE_LIMITS.maxBufferedBytes) {
      disconnect();
      return;
    }
    if (flushed) {
      clearGrace();
    } else if (graceTimer === null) {
      graceTimer = setTimeout(disconnect, SSE_BACKPRESSURE_LIMITS.graceMs);
    }
  });

  socket.on('drain', clearGrace);
  request.raw.once('close', detach);
}

export function registerChannels(
  app: FastifyInstance,
  { db, hub }: StreamDeps,
): void {
  app.get(GLOBAL_STREAM_PATH, async (request, reply) => {
    openSse(reply);
    subscribeWithBackpressure(request, reply, (listener) => hub.subscribeGlobal(listener));
    reply.hijack();
    return reply;
  });

  app.get<{ Params: { id: string } }>(
    `${ISSUES_PATH}/:id/stream`,
    async (request, reply) => {
      const { id } = request.params;

      const issue = db.select().from(issues).where(eq(issues.id, id)).get();
      if (!issue) {
        return notFound(reply, 'issue not found');
      }

      openSse(reply);
      subscribeWithBackpressure(request, reply, (listener) => hub.subscribeByIssue(id, listener));

      reply.hijack();
      return reply;
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { agentId?: string };
  }>(`${ITERATIONS_PATH}/:id/agents/stream`, async (request, reply) => {
    const agentId = request.query.agentId;
    if (typeof agentId !== 'string' || agentId.trim().length === 0) {
      return badRequest(reply, 'agentId is required');
    }

    openSse(reply);
    subscribeWithBackpressure(
      request,
      reply,
      (listener) => hub.subscribe(request.params.id, listener),
      (event) => event.agentId === agentId,
    );
    reply.hijack();
    return reply;
  });
}