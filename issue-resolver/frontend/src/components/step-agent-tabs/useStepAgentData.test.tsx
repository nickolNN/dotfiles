import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { StepAgentStatus, type StepAgent } from '@issue-resolver/shared';
import { subscribeToAgentEvents } from '../../api/sse';
import type { AgentSseCallbacks } from '../../api/sse/types';
import { useStepAgentData } from './useStepAgentData';

vi.mock('../../api/sse', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/sse')>()),
  subscribeToAgentEvents: vi.fn(),
}));

const AGENT: StepAgent = {
  id: 'run-1/worker/0',
  role: 'worker',
  index: 1,
  label: 'Исполнитель 1',
  status: StepAgentStatus.running,
  startedAt: null,
  stats: null,
};

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function agentsCalls(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).endsWith('/iterations/iter-1/agents'),
  ).length;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('useStepAgentData — resync после реконнекта', () => {
  it('onReconnect перечитывает список агентов без шагового события', async () => {
    const subscribeMock = vi.mocked(subscribeToAgentEvents);
    let callbacks: AgentSseCallbacks | null = null;
    subscribeMock.mockImplementation((_iterationId, _agentId, cb) => {
      callbacks = cb;
      return () => {};
    });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/iterations/iter-1/agents')) {
        return Promise.resolve(jsonResponse([AGENT]));
      }
      return Promise.resolve(jsonResponse([]));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() =>
      useStepAgentData({
        iterationId: 'iter-1',
        refreshKey: 0,
        statusPollMs: 0,
        emptyRetryMs: 10,
        maxEmptyRetries: 0,
      }),
    );

    await waitFor(() => expect(result.current.agents).toHaveLength(1));
    await waitFor(() => expect(callbacks).not.toBeNull());
    const before = agentsCalls(fetchMock);

    act(() => {
      callbacks?.onReconnect?.();
    });

    await waitFor(() =>
      expect(agentsCalls(fetchMock)).toBeGreaterThan(before),
    );
  });
});