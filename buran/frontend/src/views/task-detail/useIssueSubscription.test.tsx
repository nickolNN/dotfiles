import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { SetStateAction } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query';
import { subscribeToIssueEvents } from '../../api/sse';
import type { SseCallbacks } from '../../api/sse/types';
import { queryKeys } from '../../lib/query-keys';
import { useIssueSubscription } from './useIssueSubscription';
import type { LiveEvents } from './useLiveEvents';

vi.mock('../../api/sse', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/sse')>()),
  subscribeToIssueEvents: vi.fn(),
}));

function makeLive(): LiveEvents {
  return {
    liveEventsByRun: {},
    setLiveEventsByRun: vi.fn(),
    liveStatusByRun: {},
    setLiveStatusByRun: vi.fn(),
    liveMrUrls: [],
    setLiveMrUrls: vi.fn(),
    iterationErrors: {},
    setIterationErrors: vi.fn(),
    workspaceProgress: null,
    setWorkspaceProgress: vi.fn(),
    progressTimerRef: { current: null },
    scheduleProgressFade: vi.fn(),
    dismissProgress: vi.fn(),
    deleting: false,
    setDeleting: vi.fn(),
    deleteTimeoutError: null,
    setDeleteTimeoutError: vi.fn(),
    deleteTimeoutRef: { current: null },
    resetLiveEvents: vi.fn(),
    clearTimers: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('useIssueSubscription — resync после реконнекта', () => {
  it('onReconnect бампает refreshTick и заново читает issue/iterations/step-runs', async () => {
    const subscribeMock = vi.mocked(subscribeToIssueEvents);
    let callbacks: SseCallbacks | null = null;
    subscribeMock.mockImplementation((_issueId, cb) => {
      callbacks = cb;
      return () => {};
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.issue('issue-1'), null);
    queryClient.setQueryData(queryKeys.iterations('issue-1'), []);
    const stepRunsFetch = vi.fn(async () => []);
    const setRefreshTick = vi.fn((_action: SetStateAction<number>) => {});

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    renderHook(
      () => {
        useQuery({
          queryKey: queryKeys.stepRuns('iter-1'),
          queryFn: stepRunsFetch,
        });
        useIssueSubscription({
          issueId: 'issue-1',
          live: makeLive(),
          report: { reset: vi.fn(), markRunning: vi.fn(() => true) },
          resetDevops: vi.fn(),
          setState: vi.fn(),
          setRefreshTick,
          queryClient,
        });
      },
      { wrapper },
    );

    await waitFor(() => expect(stepRunsFetch).toHaveBeenCalledTimes(1));
    expect(callbacks).not.toBeNull();
    expect(setRefreshTick).not.toHaveBeenCalled();

    act(() => {
      callbacks?.onReconnect?.();
    });

    expect(setRefreshTick).toHaveBeenCalledTimes(1);
    const updater = setRefreshTick.mock.calls[0][0];
    expect(typeof updater === 'function' ? updater(4) : updater).toBe(5);
    await waitFor(() => expect(stepRunsFetch).toHaveBeenCalledTimes(2));
    expect(
      queryClient.getQueryState(queryKeys.issue('issue-1'))?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(queryKeys.iterations('issue-1'))?.isInvalidated,
    ).toBe(true);
  });
});