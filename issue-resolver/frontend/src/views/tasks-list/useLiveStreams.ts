import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { subscribeToGlobalStream } from '../../api/sse';
import {
  addDelegatedUsage,
  agentKeyOf,
  applyIssueRunning,
  applySessionEvent,
  clearDelegated,
  countStreams,
  isRunningStatus,
  parseExecutors,
  type DelegatedByIssue,
  type LiveStreams,
} from './live-streams';
import type { IssueWithActiveStep } from './types';

export function useLiveStreams(
  setIssues: Dispatch<SetStateAction<IssueWithActiveStep[]>>,
): void {
  const stateRef = useRef<LiveStreams>({});
  const delegatedRef = useRef<DelegatedByIssue>({});
  const planRef = useRef<Record<string, number>>({});

  useEffect(() => {
    const commit = (issueId: string) => {
      const streams = countStreams(stateRef.current[issueId]);
      const delegated = delegatedRef.current[issueId];
      const planExecutors = planRef.current[issueId];
      setIssues((current) =>
        current.map((issue) =>
          issue.id === issueId
            ? {
                ...issue,
                liveStreams: streams,
                delegatedTokens: delegated?.tokens ?? 0,
                delegatedCalls: delegated?.calls ?? 0,
                delegatedMalformed: delegated?.malformed ?? 0,
                planExecutors,
              }
            : issue,
        ),
      );
    };

    return subscribeToGlobalStream({
      onStepStatus: (event) => {
        const issueId = event.issueId;
        if (!issueId) return;
        const running = isRunningStatus(event.data);
        stateRef.current = applyIssueRunning(
          stateRef.current,
          issueId,
          running,
        );
        if (running) {
          delegatedRef.current = clearDelegated(delegatedRef.current, issueId);
          planRef.current = {
            ...planRef.current,
            [issueId]: parseExecutors(event.data) ?? 1,
          };
        }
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
        if (payload.event.type === 'tool_result') {
          delegatedRef.current = addDelegatedUsage(
            delegatedRef.current,
            issueId,
            payload.event.usage,
            payload.event.usageMalformed === true,
          );
        }
        commit(issueId);
      },
    });
  }, [setIssues]);
}
