import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subscribeToAgentEvents, subscribeToIssueEvents } from './sse';

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  emit(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.({ data } as MessageEvent);
  }
}

const envelope = (overrides: Record<string, unknown> = {}): unknown => ({
  type: 'step_status',
  issueId: 'issue-1',
  data: JSON.stringify({ status: 'running' }),
  ts: '2026-10-13T00:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('subscribeToIssueEvents — конверт SSE', () => {
  it('валидный конверт доезжает до колбэка', () => {
    const onStepStatus = vi.fn();
    subscribeToIssueEvents('issue-1', { onStepStatus });

    FakeEventSource.instances[0].emit(envelope());

    expect(onStepStatus).toHaveBeenCalledTimes(1);
    expect(onStepStatus.mock.calls[0][0]).toMatchObject({
      type: 'step_status',
      issueId: 'issue-1',
    });
  });

  it('отбрасывает неизвестный конверт и конверт без data/ts', () => {
    const onStepStatus = vi.fn();
    const onError = vi.fn();
    subscribeToIssueEvents('issue-1', { onStepStatus, onError });
    const source = FakeEventSource.instances[0];

    source.emit(envelope({ type: 'nope' }));
    source.emit(envelope({ issueId: undefined }));
    source.emit(envelope({ data: undefined }));
    source.emit(envelope({ ts: 42 }));

    expect(onStepStatus).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('битый JSON → onError, поток не рвётся', () => {
    const onStepStatus = vi.fn();
    const onError = vi.fn();
    subscribeToIssueEvents('issue-1', { onStepStatus, onError });
    const source = FakeEventSource.instances[0];

    source.emit('не json');
    source.emit(envelope());

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onStepStatus).toHaveBeenCalledTimes(1);
  });
});

describe('subscribeToAgentEvents — конверт и плоское событие', () => {
  it('плоское session-событие без конверта доезжает', () => {
    const onEvent = vi.fn();
    subscribeToAgentEvents('iter-1', 'agent-1', { onEvent });

    FakeEventSource.instances[0].emit({ type: 'text', text: 'привет' });

    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0][0]).toMatchObject({
      event: { type: 'text', text: 'привет' },
    });
  });

  it('неизвестный конверт не роняет поток', () => {
    const onEvent = vi.fn();
    const onError = vi.fn();
    subscribeToAgentEvents('iter-1', 'agent-1', { onEvent, onError });
    const source = FakeEventSource.instances[0];

    source.emit({ type: 'nope', issueId: 'issue-1', data: '', ts: 't' });
    source.emit({
      type: 'step_event',
      issueId: 'issue-1',
      agentId: 'agent-1',
      data: JSON.stringify({ event: { type: 'text', text: 'дальше' } }),
      ts: '2026-10-13T00:00:00.000Z',
    });

    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0][0]).toMatchObject({
      event: { type: 'text', text: 'дальше' },
    });
  });
});

describe('watchdog тишины', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('issue: тишина 45 секунд закрывает старый EventSource и создаёт новый', () => {
    const unsubscribe = subscribeToIssueEvents('issue-1', {});
    const first = FakeEventSource.instances[0];

    vi.advanceTimersByTime(44_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toBe(first.url);
    unsubscribe();
  });

  it('issue: сообщение сбрасывает watchdog', () => {
    const unsubscribe = subscribeToIssueEvents('issue-1', {});

    vi.advanceTimersByTime(40_000);
    FakeEventSource.instances[0].emit(envelope());
    vi.advanceTimersByTime(40_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    vi.advanceTimersByTime(5_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    unsubscribe();
  });

  it('issue: backoff 1s/2s/4s/8s пока тихо, сообщение сбрасывает до 45s', () => {
    const unsubscribe = subscribeToIssueEvents('issue-1', {});

    vi.advanceTimersByTime(45_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    expect(FakeEventSource.instances).toHaveLength(3);
    vi.advanceTimersByTime(2_000);
    expect(FakeEventSource.instances).toHaveLength(4);
    vi.advanceTimersByTime(4_000);
    expect(FakeEventSource.instances).toHaveLength(5);
    vi.advanceTimersByTime(8_000);
    expect(FakeEventSource.instances).toHaveLength(6);

    FakeEventSource.instances[5].emit(envelope());
    vi.advanceTimersByTime(44_000);
    expect(FakeEventSource.instances).toHaveLength(6);
    vi.advanceTimersByTime(1_000);
    expect(FakeEventSource.instances).toHaveLength(7);
    unsubscribe();
  });

  it('issue: unsubscribe очищает таймеры и закрывает источник', () => {
    const unsubscribe = subscribeToIssueEvents('issue-1', {});
    unsubscribe();

    expect(FakeEventSource.instances[0].close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('issue: onReconnect вызывается на каждом пересоздании, не на сообщениях', () => {
    const onReconnect = vi.fn();
    const unsubscribe = subscribeToIssueEvents('issue-1', { onReconnect });

    FakeEventSource.instances[0].emit(envelope());
    expect(onReconnect).not.toHaveBeenCalled();

    vi.advanceTimersByTime(45_000);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(onReconnect).toHaveBeenCalledTimes(2);

    FakeEventSource.instances[2].emit(envelope());
    expect(onReconnect).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('agent: onReconnect вызывается при пересоздании и не вызывается после unsubscribe', () => {
    const onReconnect = vi.fn();
    const unsubscribe = subscribeToAgentEvents('iter-1', 'agent-1', {
      onReconnect,
    });

    vi.advanceTimersByTime(45_000);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    unsubscribe();
    vi.advanceTimersByTime(120_000);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('agent: тишина пересоздаёт, сообщение сбрасывает, unsubscribe останавливает', () => {
    const unsubscribe = subscribeToAgentEvents('iter-1', 'agent-1', {});
    const first = FakeEventSource.instances[0];

    vi.advanceTimersByTime(44_000);
    first.emit({ type: 'text', text: 'привет' });
    vi.advanceTimersByTime(44_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toBe(first.url);

    unsubscribe();
    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.instances).toHaveLength(2);
  });
});