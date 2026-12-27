import { Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import type { PiSessionFileEntry } from '@issue-resolver/shared';
import { readSessionFile, type SessionFileLocation } from '../pi/session-file';

async function* ndjsonLines(
  entries: AsyncIterable<PiSessionFileEntry>,
): AsyncGenerator<string> {
  for await (const entry of entries) {
    yield `${JSON.stringify(entry)}\n`;
  }
}

export function sendSessionNdjson(
  reply: FastifyReply,
  located: SessionFileLocation,
): FastifyReply {
  const reader = readSessionFile(located.path);
  return reply
    .type('application/x-ndjson')
    .header('x-session-source', located.source)
    .send(Readable.from(ndjsonLines(reader.entries)));
}
