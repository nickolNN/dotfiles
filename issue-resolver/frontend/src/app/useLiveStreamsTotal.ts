import { useEffect, useState } from 'react';
import { subscribeToGlobalStream } from '../api/sse';
import {
  agentKeyOf,
  applyIssueRunning,
  applySessionEvent,
  isRunningStatus,
  totalStreams,
  type LiveStreams,
} from '../views/tasks-list/live-streams';

export function useLiveStreamsTotal(): number {
  const [total, setTotal] = useState(0);

  useEffect(() => {
    let state: LiveStreams = {};
    const commit = () => setTotal(totalStreams(state));

    return subscribeToGlobalStream({
      onStepStatus: (event) => {
        const issueId = event.issueId;
        if (!issueId) return;
        state = applyIssueRunning(state, issueId, isRunningStatus(event.data));
        commit();
      },
      onStepEvent: (payload, raw) => {
        const issueId = raw.issueId;
        if (!issueId) return;
        state = applySessionEvent(
          state,
          issueId,
          agentKeyOf(payload.stepRunId, payload.agentId),
          payload.event,
        );
        commit();
      },
    });
  }, []);

  return total;
}
