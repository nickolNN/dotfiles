import { appendStepRunEvent, updateStepRun } from '../../repositories/step-runs.repo';
import { startAgentSession } from '../../pi/agent-session';
import { anchoredPreviousReportPath } from '../report-warnings';
import { MANAGER_RUN_HEARTBEAT_MS } from './tracking';
import type { ManagerRunDeps, RunManagerAgentInput } from './types';

export type ManagerRunSession = ReturnType<typeof startAgentSession>;

export interface ManagerRunSessionInput {
  deps: ManagerRunDeps;
  input: RunManagerAgentInput;
  stepRunId: string;
  managerRunId: string;
  onAnchor: (path: string) => void;
}

export function createManagerSession({
  deps,
  input,
  stepRunId,
  managerRunId,
  onAnchor,
}: ManagerRunSessionInput): ManagerRunSession {
  const anchor: { path: string | null } = { path: null };
  return startAgentSession(
    {
      sse: deps.sse,
      store: {
        appendStepRunEvent: (id, event) =>
          appendStepRunEvent(deps.db, id, event),
        updateStepRun: (id, patch) => updateStepRun(deps.db, id, patch),
      },
    },
    {
      issueId: input.issueId,
      sessionId: managerRunId,
      persistStepRunId: stepRunId,
      heartbeatMs: MANAGER_RUN_HEARTBEAT_MS,
      onEvent: (event) => {
        if (anchor.path === null) {
          anchor.path = anchoredPreviousReportPath(event);
          if (anchor.path !== null) onAnchor(anchor.path);
        }
      },
    },
  );
}