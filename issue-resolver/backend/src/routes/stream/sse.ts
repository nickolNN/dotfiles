import type { FastifyReply } from 'fastify';

const SSE_PING_INTERVAL_MS = 15_000;

export function openSse(reply: FastifyReply): void {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  reply.raw.flushHeaders();
  reply.raw.write(': connected\n\n');
  const ping = setInterval(() => {
    reply.raw.write(': ping\n\n');
  }, SSE_PING_INTERVAL_MS);
  reply.raw.on('close', () => {
    clearInterval(ping);
  });
}