import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SSEEvent } from '@issue-resolver/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';
import {
  SSE_BACKPRESSURE_LIMITS,
  subscribeWithBackpressure,
} from '../src/routes/stream/channels';
import { InMemorySseHub, type SseListener } from '../src/sse/hub';

const NOW = '2026-06-01T00:00:00.000Z';
const ISSUES_PATH = '/issue-resolver/api/v1/issues';
const ITERATIONS_PATH = '/issue-resolver/api/v1/iterations';
const GLOBAL_STREAM_PATH = '/issue-resolver/api/v1/stream';
const DEFAULT_LIMITS = { ...SSE_BACKPRESSURE_LIMITS };
const FLOOD_BYTES = 16 * 1024 * 1024;

function logEvent(issueId: string, data = 'x'): SSEEvent {
  return { type: 'log', issueId, iterationId: 'iter-1', data, ts: NOW };
}

function agentEvent(
  issueId: string,
  iterationId: string,
  agentId: string,
  data: string,
): SSEEvent {
  return {
    type: 'step_event',
    issueId,
    iterationId,
    stepRunId: iterationId,
    agentId,
    stream: 'system',
    data,
    ts: NOW,
  };
}

function fakeConnection(
  subscribe: (listener: SseListener) => () => void,
  accept?: (event: SSEEvent) => boolean,
) {
  const socket = Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    destroy: vi.fn(),
    writableLength: 0,
    destroyed: false,
  });
  socket.destroy.mockImplementation(() => {
    socket.destroyed = true;
  });
  const requestRaw = new EventEmitter();
  let unsubscribed = 0;
  subscribeWithBackpressure(
    { raw: requestRaw } as unknown as { raw: IncomingMessage },
    { raw: socket } as unknown as { raw: ServerResponse },
    (listener) => {
      const unsubscribe = subscribe(listener);
      return () => {
        unsubscribed += 1;
        unsubscribe();
      };
    },
    accept,
  );
  return {
    socket,
    requestRaw,
    unsubscribed: () => unsubscribed,
    close: () => requestRaw.emit('close'),
  };
}

describe('дефолты backpressure', () => {
  it('grace 120 с и byte cap 32 МБ на соединение', () => {
    expect(DEFAULT_LIMITS).toEqual({
      graceMs: 120_000,
      maxBufferedBytes: 32 * 1024 * 1024,
    });
  });
});

describe('subscribeWithBackpressure', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.assign(SSE_BACKPRESSURE_LIMITS, DEFAULT_LIMITS);
  });

  it('зависший читатель отключается ровно через grace, дедлайн не сбрасывается', () => {
    const hub = new InMemorySseHub();
    const conn = fakeConnection((listener) => hub.subscribeGlobal(listener));
    conn.socket.write.mockReturnValue(false);

    hub.publish(logEvent('issue-1'));
    expect(conn.socket.destroy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    hub.publish(logEvent('issue-1'));
    vi.advanceTimersByTime(59_999);
    expect(conn.socket.destroy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(conn.socket.destroy).toHaveBeenCalledTimes(1);
    expect(conn.unsubscribed()).toBe(1);
    expect(conn.socket.listenerCount('drain')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    hub.publish(logEvent('issue-1'));
    expect(conn.socket.write).toHaveBeenCalledTimes(2);
  });

  it('превышение byte cap отключает сразу, даже если write успешен', () => {
    SSE_BACKPRESSURE_LIMITS.maxBufferedBytes = 1024;
    const hub = new InMemorySseHub();
    const stalled = fakeConnection((listener) => hub.subscribeGlobal(listener));
    stalled.socket.write.mockReturnValue(false);
    stalled.socket.writableLength = 2048;

    hub.publish(logEvent('issue-1'));
    expect(stalled.socket.destroy).toHaveBeenCalledTimes(1);
    expect(stalled.unsubscribed()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(stalled.socket.listenerCount('drain')).toBe(0);

    const flushed = fakeConnection((listener) => hub.subscribeGlobal(listener));
    flushed.socket.writableLength = 2048;
    hub.publish(logEvent('issue-1'));
    expect(flushed.socket.destroy).toHaveBeenCalledTimes(1);
    expect(flushed.unsubscribed()).toBe(1);
  });

  it('drain до истечения grace сохраняет соединение и разрешает новый stall', () => {
    const hub = new InMemorySseHub();
    const conn = fakeConnection((listener) => hub.subscribeGlobal(listener));
    conn.socket.write.mockReturnValue(false);

    hub.publish(logEvent('issue-1'));
    vi.advanceTimersByTime(60_000);
    conn.socket.emit('drain');
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(120_000);
    expect(conn.socket.destroy).not.toHaveBeenCalled();
    expect(conn.unsubscribed()).toBe(0);

    hub.publish(logEvent('issue-1'));
    expect(conn.socket.write).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(120_000);
    expect(conn.socket.destroy).toHaveBeenCalledTimes(1);
  });

  it('отключение медленного подписчика не затрагивает других', () => {
    const hub = new InMemorySseHub();
    const slow = fakeConnection((listener) => hub.subscribeGlobal(listener));
    const fast = fakeConnection((listener) => hub.subscribeGlobal(listener));
    slow.socket.write.mockReturnValue(false);

    hub.publish(logEvent('issue-1'));
    vi.advanceTimersByTime(120_000);
    expect(slow.socket.destroy).toHaveBeenCalledTimes(1);
    expect(fast.socket.destroy).not.toHaveBeenCalled();

    hub.publish(logEvent('issue-1'));
    expect(fast.socket.write).toHaveBeenCalledTimes(2);
    expect(slow.socket.write).toHaveBeenCalledTimes(1);
  });

  it('close очищает таймер и слушатели, без утечек', () => {
    const hub = new InMemorySseHub();
    const conn = fakeConnection((listener) => hub.subscribeGlobal(listener));
    conn.socket.write.mockReturnValue(false);

    hub.publish(logEvent('issue-1'));
    expect(vi.getTimerCount()).toBe(1);
    expect(conn.socket.listenerCount('drain')).toBe(1);

    conn.close();
    expect(conn.unsubscribed()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(conn.socket.listenerCount('drain')).toBe(0);
    expect(conn.requestRaw.listenerCount('close')).toBe(0);

    vi.advanceTimersByTime(120_000);
    expect(conn.socket.destroy).not.toHaveBeenCalled();
    hub.publish(logEvent('issue-1'));
    expect(conn.socket.write).toHaveBeenCalledTimes(1);
  });

  it('фильтр agentId отсекает чужие события до записи в сокет', () => {
    const hub = new InMemorySseHub();
    const conn = fakeConnection(
      (listener) => hub.subscribe('iter-1', listener),
      (event) => event.agentId === 'w0',
    );

    hub.publish(agentEvent('issue-1', 'iter-1', 'w1', 'чужое'));
    expect(conn.socket.write).not.toHaveBeenCalled();

    hub.publish(agentEvent('issue-1', 'iter-1', 'w0', 'своё'));
    expect(conn.socket.write).toHaveBeenCalledTimes(1);
  });
});

function openStalled(
  url: string,
): Promise<{ closed: Promise<void>; req: http.ClientRequest; resume: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.pause();
      res.on('error', () => undefined);
      const closed = new Promise<void>((done) => {
        res.on('close', () => done());
      });
      resolve({ closed, req, resume: () => res.resume() });
    });
    req.on('error', reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function closedWithin(ms: number, closed: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('соединение не закрыто за отведённое время')),
      ms,
    );
    closed.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitFor(condition: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('условие не выполнено за отведённое время');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function flood(
  hub: InMemorySseHub,
  makeEvent: (data: string) => SSEEvent,
  totalBytes: number,
): Promise<void> {
  const data = 'x'.repeat(64 * 1024);
  for (let sent = 0; sent < totalBytes; sent += data.length) {
    hub.publish(makeEvent(data));
    if (sent % (256 * 1024) === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

describe('SSE backpressure по реальному HTTP', () => {
  const apps: Array<{ close: () => Promise<void> }> = [];
  const clients: Array<{ destroy: () => void }> = [];

  afterEach(async () => {
    Object.assign(SSE_BACKPRESSURE_LIMITS, DEFAULT_LIMITS);
    clients.splice(0).forEach((client) => client.destroy());
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function startServer(
    hub: InMemorySseHub,
  ): Promise<{ base: string; issueId: string; iterationId: string }> {
    const db = createDb(':memory:');
    const issueId = randomUUID();
    db.insert(issues)
      .values({
        id: issueId,
        title: 'Задача backpressure',
        jira_issue_url: null,
        pipeline_steps: ['resolve'],
        container_name: null,
        status: 'pending',
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    const iterationId = randomUUID();
    db.insert(iterations)
      .values({
        id: iterationId,
        issue_id: issueId,
        number: 1,
        context: '',
        steps: ['resolve'],
        status: 'running',
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    const app = buildApp(db, { sse: hub });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('server has no TCP address');
    }
    return { base: `http://127.0.0.1:${address.port}`, issueId, iterationId };
  }

  it('global: зависший читатель отключается по grace', async () => {
    SSE_BACKPRESSURE_LIMITS.graceMs = 300;
    const hub = new InMemorySseHub();
    const { base, issueId } = await startServer(hub);
    const { closed, req, resume } = await openStalled(`${base}${GLOBAL_STREAM_PATH}`);
    clients.push(req);

    await flood(hub, (data) => logEvent(issueId, data), FLOOD_BYTES);
    await sleep(600);
    resume();
    await closedWithin(10_000, closed);
  }, 20_000);

  it('by-issue: превышение byte cap отключает сразу, без ожидания grace', async () => {
    SSE_BACKPRESSURE_LIMITS.graceMs = 60_000;
    SSE_BACKPRESSURE_LIMITS.maxBufferedBytes = 64 * 1024;
    const hub = new InMemorySseHub();
    const { base, issueId } = await startServer(hub);
    const { closed, req, resume } = await openStalled(`${base}${ISSUES_PATH}/${issueId}/stream`);
    clients.push(req);

    await flood(hub, (data) => logEvent(issueId, data), FLOOD_BYTES);
    resume();
    await closedWithin(10_000, closed);
  }, 20_000);

  it('agents: медленный отключён по cap, здоровый продолжает получать события', async () => {
    SSE_BACKPRESSURE_LIMITS.graceMs = 60_000;
    SSE_BACKPRESSURE_LIMITS.maxBufferedBytes = 4 * 1024 * 1024;
    const hub = new InMemorySseHub();
    const { base, issueId, iterationId } = await startServer(hub);
    const agentId = `${iterationId}.w0`;
    const url =
      `${base}${ITERATIONS_PATH}/${iterationId}/agents/stream` +
      `?agentId=${encodeURIComponent(agentId)}`;
    const { closed, req, resume } = await openStalled(url);
    clients.push(req);

    const controller = new AbortController();
    const response = await fetch(url, { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('no response body');
    const decoder = new TextDecoder();
    let received = '';
    let pumping = true;
    const pump = (async () => {
      while (pumping) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) received += decoder.decode(value, { stream: true });
      }
    })();

    try {
      await flood(
        hub,
        (data) => agentEvent(issueId, iterationId, agentId, data),
        FLOOD_BYTES,
      );
      resume();
      await closedWithin(10_000, closed);

      const marker = agentEvent(issueId, iterationId, agentId, 'маркер после отключения');
      hub.publish(marker);
      await waitFor(() => received.includes(JSON.stringify(marker)));
    } finally {
      pumping = false;
      controller.abort();
      await reader.cancel().catch(() => undefined);
      await pump.catch(() => undefined);
    }
  }, 20_000);
});