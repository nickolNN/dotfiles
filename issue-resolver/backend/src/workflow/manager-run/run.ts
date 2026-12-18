import {
  IssueRunKind,
  PipelineStep,
  SessionAddress,
  StepRunStatus,
  stepRunOutcome,
} from '@issue-resolver/shared';
import {
  issueSessionDir,
  sessionDisplayName,
} from '../../pi/session-paths';
import { runTarget } from '../../pi/session-registry';
import { stepExcludeTools, stepSkills } from '../../pi/tool-policy';
import { stallRecoveries } from '../../pi/stall-recovery';
import { describeReportArtifacts } from '../report-archive';
import { buildManagerPrompt } from '../manager-prompt';
import { MANAGER_SYSTEM_APPEND } from '../prompts';
import { readReportJson } from '../report-render';
import { STEP_FAILURE_TEXT } from '../step-failure';
import {
  resolveAgentStallTimeoutMs,
  withAgentStallGuard,
} from '../timeout';
import { stepStatusEvent } from '../sse-events';
import { beginManagerRun, recordManagerRun } from './prepare';
import { createManagerSession } from './step-session';
import { settleManagerRun } from './settle';
import { isManagerRunActive } from './tracking';
import { skipIfActive } from '../../util/active-runs';
import type { EngineReportDoc } from '../iteration-report-engine';
import type {
  ManagerRunDeps,
  ManagerRunState,
  RunManagerAgentInput,
} from './types';

export async function runManagerAgent(
  deps: ManagerRunDeps,
  input: RunManagerAgentInput,
): Promise<void> {
  const managerRunId = SessionAddress.forIssueRun(
    input.issueId,
    IssueRunKind.manager,
  ).toString();

  if (
    skipIfActive(isManagerRunActive, IssueRunKind.manager, input.issueId, input.trigger)
  ) {
    return;
  }

  const stepRunId = await recordManagerRun(deps, input);
  if (stepRunId === null) return;

  const begun = beginManagerRun(deps, input, managerRunId, stepRunId);
  if (!begun.ok) {
    await begun.done;
    return;
  }
  const { startedAt } = begun;

  const state: ManagerRunState = {
    status: StepRunStatus.failed,
    failure: undefined,
    anchorPath: null,
    doc: null,
  };
  const session = createManagerSession({
    deps,
    input,
    stepRunId,
    managerRunId,
    onAnchor: (path) => {
      state.anchorPath = path;
    },
  });

  try {
    const prompt = await buildManagerPrompt(deps.db, deps, input);
    state.doc = readReportJson(input.hostDir).raw as EngineReportDoc | null;
    const managerRun = deps.pi.run(input.containerName, prompt, {
      cwd: input.hostDir,
      tools: ['write'],
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      stepRunId: managerRunId,
      issueId: input.issueId,
      registry: deps.control,
      sessionDir: issueSessionDir(input.issueId),
      excludeTools: stepExcludeTools(),
      skills: stepSkills(PipelineStep.manager),
      systemAppend: MANAGER_SYSTEM_APPEND,
      sessionName: sessionDisplayName({
        step: PipelineStep.manager,
        issueId: input.issueId,
      }),
      ...session.callbacks,
    });
    const stallMs = resolveAgentStallTimeoutMs();
    const result = await withAgentStallGuard(managerRun, {
      stallMs,
      label: 'manager agent',
      activity: () => session.activity(),
      recover: stallRecoveries({
        control: deps.control,
        target: runTarget(managerRunId),
        graceMs: stallMs,
      }),
      onStall: () => {
        void deps.control?.send(runTarget(managerRunId), {
          type: 'abort_retry',
        });
        deps.control?.abort(managerRunId);
      },
    });
    state.observedModel = result.stats?.model ?? undefined;
    session.setStats(result.stats ?? null);
    const outcome = stepRunOutcome({
      exitCode: result.exitCode,
      report: result.report,
      modelReplied: result.modelReplied,
      requiresStepReport: false,
      aborted: result.aborted,
    });
    state.status =
      outcome.status === StepRunStatus.success
        ? StepRunStatus.success
        : StepRunStatus.failed;
    if (state.status === StepRunStatus.failed) {
      state.failure =
        outcome.failure === null
          ? `exit status: ${outcome.status}`
          : STEP_FAILURE_TEXT[outcome.failure];
    }
  } catch (error) {
    state.failure = error;
    state.status = StepRunStatus.failed;
  } finally {
    await settleManagerRun(deps, input, {
      session,
      stepRunId,
      startedAt,
      state,
    });
  }

  deps.sse.publish(
    stepStatusEvent(input.issueId, managerRunId, state.status),
  );
  const durationMs = Date.now() - startedAt;
  if (state.status === StepRunStatus.success) {
    console.log(
      `manager agent finished: issue=${input.issueId} trigger=${input.trigger ?? 'unknown'} durationMs=${durationMs} artifacts: ${describeReportArtifacts(input.hostDir)}`,
    );
    return;
  }
  console.error('manager agent failed', {
    issueId: input.issueId,
    durationMs,
    error: state.failure,
  });
}