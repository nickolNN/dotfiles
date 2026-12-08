import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { subscribeToGlobalStream } from '../../api/sse';
import {
  agentKeyOf,
  applyIssueRunning,
  applySessionEvent,
  countStreams,
  isRunningStatus,
  type LiveStreams,
} from './live-streams';
import type { IssueWithActiveStep } from './types';

export function useLiveStreams(
  setIssues: Dispatch<SetStateAction<IssueWithActiveStep[]>>,
): void {
  const stateRef = useRef<LiveStreams>({});

  useEffect(() => {
    const commit = (issueId: string) => {
      const streams = countStreams(stateRef.current[issueId]);
      setIssues((current) =>
        current.map((issue) =>
          issue.id === issueId ? { ...issue, liveStreams: streams } : issue,
        ),
      );
    };

    return subscribeToGlobalStream({
      onStepStatus: (event) => {
        const issueId = event.issueId;
        if (!issueId) return;
        stateRef.current = applyIssueRunning(
          stateRef.current,
          issueId,
          isRunningStatus(event.data),
        );
        commit(issueId);
      },
      onStepEvent: (payload, raw) => {
        const issueId = raw.issueId;
        if (!issueId) return;
        const key = agentKeyOf(payload.stepRunId, payload.agentId);
        stateRef.current = applySessionEvent(
          stateRef.current,
          issueId,
          key,
          payload.event,
        );
        commit(issueId);
      },
    });
  }, [setIssues]);
}
