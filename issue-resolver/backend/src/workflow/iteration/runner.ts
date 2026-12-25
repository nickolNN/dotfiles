import type {
  ChangeClass,
  ExecutionPlan,
  SessionQuestionEvent,
  StepReportScenario,
} from '@issue-resolver/shared';
import {
  MAX_PIPELINE_ATTEMPTS,
  MAX_SELF_RETRIES,
  SELF_RETRY_STEPS,
  PipelineStep,
  SessionNoticeLevel,
  StepRunStatus,
  StepTransitionKind,
  TaskStatus,
  changeClassSkips,
  maxExecutorsFor,
  nextStepDecision,
} from '@issue-resolver/shared';
import { previousAttemptFeedback, type PrTarget } from '../prompts';
import { noticeEvent, stepEvent, stepStatusEvent } from '../sse-events';
import { RefineGateKind } from './refine-gate';
import {
  resolveAgentStallTimeoutMs,
  resolveAgentTimeoutMs,
} from '../timeout';
import {
  DEFAULT_WORKSPACE_ROOT,
  containerNameFor,
  workspaceContainerDirFor,
  workspaceHostDirFor,
} from '../../workspace/paths';
import type {
  RunIterationInput,
  RunIterationResult,
  WorkflowDeps,
} from './contracts';
import { canonicalStepOrder } from './pipeline-order';
import type { StepExecutionPlan } from './step-execution';
import { applyRefineGate } from './refine-gate';
import { runStepAttempt } from './step-cycle';
import { verifyResolveChangeClass } from './change-class-verify';
import { crashFeedback, failedStepFeedback } from './retry-feedback';
import {
  finishIteration,
  type IterationTerminalStatus,
  type TerminalEnv,
} from './terminal';

export async function runIteration(
  deps: WorkflowDeps,
  input: RunIterationInput,
): Promise<RunIterationResult> {
  const { issue, iteration } = input;
  const workspaceRoot = deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const containerName = containerNameFor(issue.id);
  const workspaceHostDir = workspaceHostDirFor(workspaceRoot, issue.id);
  const workspaceContainerPath = workspaceContainerDirFor(issue.id);

  const repoWorkspaces = input.preparedRepoWorkspaces ?? [];
  const repoPaths = repoWorkspaces.map((workspace) => workspace.path);
  const prTargets: PrTarget[] = repoWorkspaces.map((workspace) => {
    const repo = input.repositories.find(
      (item) => item.repository_url === workspace.repoUrl,
    );
    return {
      path: workspace.path,
      repoUrl: workspace.repoUrl,
      baseBranch:
        repo?.default_branch ?? repo?.base_branch ?? workspace.branch,
      createMr: repo?.create_mr ?? false,
    };
  });

  const rawSteps =
    iteration.steps.length > 0 ? iteration.steps : issue.pipelineSteps;
  const steps = canonicalStepOrder(rawSteps);

  let stepIndex = input.resumeFromStep
    ? Math.max(0, steps.indexOf(input.resumeFromStep))
    : 0;
  let pipelineAttempt = 1;
  const attemptByStep = new Map<PipelineStep, number>(
    Object.entries(input.initialAttempts ?? {}) as [PipelineStep, number][],
  );
  const nextAttempt = (step: PipelineStep): number => {
    const next = (attemptByStep.get(step) ?? 0) + 1;
    attemptByStep.set(step, next);
    return next;
  };
  let stepRetries = 0;
  let resolveChangeClass: ChangeClass | null = null;
  let resolveScenarios: StepReportScenario[] = [];
  let resumeWorkers = false;
  let refineAutonomous = false;
  let feedback: string | null = input.resumeFeedback ?? null;
  let refinedPlan: string | null = input.resumePlan ?? null;
  let refinedExecution: ExecutionPlan | null = input.resumeExecution ?? null;
  const agentTimeoutMs = input.agentTimeoutMs ?? resolveAgentTimeoutMs();
  const agentStallMs = input.agentStallTimeoutMs ?? resolveAgentStallTimeoutMs();
  const maxExecutors = maxExecutorsFor(iteration.worker_count);

  const env: TerminalEnv = {
    issue,
    iteration,
    workspaceHostDir,
    workspaceContainerPath,
    containerName,
    repoPaths,
    thinkingLevel: input.thinking_level,
    steps,
  };

  const plan: StepExecutionPlan = {
    deps,
    input,
    steps,
    prTargets,
    containerName,
    workspaceHostDir,
    workspaceContainerPath,
    repoPaths,
    maxExecutors,
    agentTimeoutMs,
    agentStallMs,
  };

  const finish = (status: IterationTerminalStatus): RunIterationResult =>
    finishIteration(deps, env, status, {
      iterationStatus: status,
      needsInput: false,
    });

  // needs_input waits for the user, so it must not notify the terminal hook.
  const finishNeedsInput = (): RunIterationResult => ({
    iterationStatus: TaskStatus.failed,
    needsInput: true,
  });

  while (stepIndex < steps.length) {
    const step = steps[stepIndex];
    if (changeClassSkips(step, resolveChangeClass)) {
      const stepRun = await deps.store.createStepRun({
        issueId: issue.id,
        iterationId: iteration.id,
        step,
        attempt: nextAttempt(step),
        context: iteration.context,
      });
      await deps.store.updateStepRun(stepRun.id, {
        status: StepRunStatus.skipped,
        feedback: `Skipped: resolve changeClass=${resolveChangeClass}, no ${step} needed`,
      });
      deps.sse.publish(
        stepStatusEvent(issue.id, stepRun.id, StepRunStatus.skipped, {
          iterationId: iteration.id,
          step,
        }),
      );
      stepIndex += 1;
      stepRetries = 0;
      continue;
    }
    const model = (input.step_models?.[step] ?? input.model) || undefined;
    const thinkingLevel =
      (input.step_thinking_levels?.[step] ?? input.thinking_level) || undefined;

    const autonomous = refineAutonomous && step === PipelineStep.refine;
    if (step !== PipelineStep.refine) refineAutonomous = false;
    const attemptOutcome = await runStepAttempt(plan, {
      step,
      attempt: nextAttempt(step),
      feedback,
      refinedPlan,
      refinedExecution,
      model,
      thinkingLevel,
      autonomous,
      resumeWorkers,
      resolveScenarios,
    });
    resumeWorkers = false;
    if (attemptOutcome.kind === 'crashed') {
      const maxSelf = MAX_SELF_RETRIES[step] ?? 0;
      if (SELF_RETRY_STEPS.has(step) && stepRetries < maxSelf) {
        stepRetries += 1;
        feedback = crashFeedback(step, attemptOutcome.message, {
          attempt: stepRetries,
          max: maxSelf,
        });
        resumeWorkers = true;
        continue;
      }

      return finish(TaskStatus.failed);
    }

    const { stepRun, result, report, status, agentWorkingDir } =
      attemptOutcome.attempt;

    const parkNeedsInput = (): RunIterationResult => {
      const summary =
        report?.summary?.trim() ||
        `Шаг ${step} остановился и ждёт вашего решения.`;
      const question: SessionQuestionEvent = {
        type: 'question',
        id: `needs-input-${stepRun.id}`,
        method: 'editor',
        title: `Шаг ${step} ждёт вашего решения`,
        message: summary,
      };
      deps.sse.publish(stepEvent(issue.id, iteration.id, stepRun.id, question));
      void deps.store.appendStepRunEvent(stepRun.id, question);
      return finishNeedsInput();
    };

    if (step === PipelineStep.refine && status === StepRunStatus.success) {
      const gate = await applyRefineGate({
        deps,
        issueId: issue.id,
        iterationId: iteration.id,
        stepRunId: stepRun.id,
        agentWorkingDir,
        workspaceHostDir,
        steps,
        maxExecutors,
        report,
        stepRetries,
      });
      if (gate.kind === RefineGateKind.failed) {
        return finish(TaskStatus.failed);
      }
      if (gate.kind === RefineGateKind.retry) {
        stepRetries += 1;
        feedback = gate.feedback;
        continue;
      }
      refinedPlan = gate.refinedPlan;
      refinedExecution = gate.refinedExecution;
    }

    if (step === PipelineStep.resolve && status === StepRunStatus.success) {
      resolveChangeClass = report?.changeClass ?? null;
      resolveScenarios = report?.scenarios ?? [];
      const classWarning = await verifyResolveChangeClass(
        deps.git,
        repoPaths,
        resolveChangeClass,
      );
      if (classWarning !== null) {
        const notice = noticeEvent(SessionNoticeLevel.warning, classWarning);
        deps.sse.publish(stepEvent(issue.id, iteration.id, stepRun.id, notice));
        void deps.store.appendStepRunEvent(stepRun.id, notice);
      }
    }

    if (status === StepRunStatus.aborted) {
      return finish(TaskStatus.cancelled);
    }

    if (status === StepRunStatus.needs_input) {
      return parkNeedsInput();
    }

    if (status === StepRunStatus.failed && SELF_RETRY_STEPS.has(step)) {
      const maxSelf = MAX_SELF_RETRIES[step] ?? 0;
      if (stepRetries < maxSelf) {
        stepRetries += 1;
        feedback = failedStepFeedback(step, report, result, {
          attempt: stepRetries,
          max: maxSelf,
        });
        resumeWorkers = true;
        continue;
      }
    }

    const decision = nextStepDecision({
      steps,
      currentStep: step,
      result:
        status === StepRunStatus.success
          ? StepRunStatus.success
          : StepRunStatus.failed,
      attempt: pipelineAttempt,
      maxAttempts: MAX_PIPELINE_ATTEMPTS,
      report,
    });

    switch (decision.kind) {
      case StepTransitionKind.advance:
        if (decision.iterationCompleted) {
          return finish(TaskStatus.completed);
        }
        stepIndex += 1;
        stepRetries = 0;
        break;
      case StepTransitionKind.retry_resolve:
        feedback = previousAttemptFeedback(step, report);
        pipelineAttempt = decision.attempt;
        stepIndex = steps.indexOf(PipelineStep.resolve);
        stepRetries = 0;
        break;
      case StepTransitionKind.replan:
        feedback = previousAttemptFeedback(step, report);
        pipelineAttempt = decision.attempt;
        stepIndex = steps.indexOf(PipelineStep.refine);
        stepRetries = 0;
        refineAutonomous = true;
        break;
      case StepTransitionKind.iteration_failed:
        return finish(TaskStatus.failed);
    }
  }

  return finish(TaskStatus.completed);
}