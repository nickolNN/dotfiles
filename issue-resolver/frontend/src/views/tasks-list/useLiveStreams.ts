import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { StepRunStatus } from '@issue-resolver/shared';
import { subscribeToGlobalStream } from '../../api/sse';
import { isRecord } from '../../api/guards';
import {
  agentKeyOf,
  applyAgentSeen,
  applyIssueRunning,
  applyToolResult,
  applyToolUse,
  countStreams,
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
        let running = false;
        try {
          const parsed: unknown = JSON.parse(event.data ?? '');
          running =
            isRecord(parsed) && parsed.status === StepRunStatus.running;
        } catch {
          running = false;
        }
        stateRef.current = applyIssueRunning(stateRef.current, issueId, running);
        commit(issueId);
      },
      onStepEvent: (payload, raw) => {
        const issueId = raw.issueId;
        if (!issueId) return;
        const key = agentKeyOf(payload.stepRunId, payload.agentId);
        const event = payload.event;
        if (event.type === 'tool_use') {
          stateRef.current = applyToolUse(
            stateRef.current,
            issueId,
            key,
            event.toolName,
          );
        } else if (event.type === 'tool_result') {
          stateRef.current = applyToolResult(stateRef.current, issueId, key);
        } else {
          stateRef.current = applyAgentSeen(stateRef.current, issueId, key);
        }
        commit(issueId);
      },
    });
  }, [setIssues]);
}
