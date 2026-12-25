import { useEffect, useState } from 'react';
import type { PiSessionFileEntry } from '@issue-resolver/shared';
import { fetchSessionHistory } from '../api/client';
import { messageOf } from '../lib/errors';

export interface SessionHistoryState {
  entries: PiSessionFileEntry[];
  loading: boolean;
  error: string | null;
}

const EMPTY: SessionHistoryState = { entries: [], loading: false, error: null };

export function useSessionHistory(
  path: string | null,
  version = 0,
): SessionHistoryState {
  const [state, setState] = useState<{
    path: string;
    entries: PiSessionFileEntry[];
    loading: boolean;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!path) {
      setState(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setState({ path, entries: [], loading: true, error: null });
    fetchSessionHistory(path, { signal: controller.signal })
      .then((history) => {
        if (cancelled) return;
        setState({ path, entries: history.entries, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setState({ path, entries: [], loading: false, error: messageOf(error) });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [path, version]);

  if (!path) return EMPTY;
  if (!state || state.path !== path) {
    return { entries: [], loading: true, error: null };
  }
  return { entries: state.entries, loading: state.loading, error: state.error };
}
