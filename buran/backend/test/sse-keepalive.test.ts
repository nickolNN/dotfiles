import { EventEmitter } from 'node:events';
import type { FastifyReply } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSse } from '../src/routes/stream/sse';

function fakeReply() {
  const raw = Object.assign(new EventEmitter(), {
    writeHead: vi.fn(),
    flushHeaders: vi.fn(),
    write: vi.fn(),
  });
  return { raw, reply: { raw } as unknown as FastifyReply };
}

function pingCount(raw: { write: ReturnType<typeof vi.fn> }): number {
  return raw.write.mock.calls.filter(([chunk]) => chunk === ': ping\n\n')
    .length;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('openSse keepalive', () => {
  it('пишет комментарий ping каждые 15 секунд', () => {
    const { raw, reply } = fakeReply();
    openSse(reply);

    expect(raw.write).toHaveBeenCalledWith(': connected\n\n');
    expect(pingCount(raw)).toBe(0);

    vi.advanceTimersByTime(15_000);
    expect(pingCount(raw)).toBe(1);

    vi.advanceTimersByTime(30_000);
    expect(pingCount(raw)).toBe(3);
    expect(raw.write).toHaveBeenLastCalledWith(': ping\n\n');
  });

  it('close соединения останавливает ping', () => {
    const { raw, reply } = fakeReply();
    openSse(reply);

    vi.advanceTimersByTime(15_000);
    expect(pingCount(raw)).toBe(1);

    raw.emit('close');
    vi.advanceTimersByTime(120_000);
    expect(pingCount(raw)).toBe(1);
  });
});