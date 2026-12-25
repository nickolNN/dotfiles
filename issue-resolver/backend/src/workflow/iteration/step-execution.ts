import { dirname } from 'node:path';
import { PipelineStep } from '@issue-resolver/shared';
import type {
  ExecutionPlan,
  PiLiveEvent,
  SessionNoticeEvent,
  SessionQuestionEvent,
  StepExecutionResult,
  StepReportScenario,
  StepRun,
  WorkerTask,
} from '@issue-resolver/shared';
import {
  ExecutionMode,
  SessionAddress,
  StepRunStatus,
  TaskStatus,
  planExecutionMode,
} from '@issue-resolver/shared';
import type { RepoChangeDigest } from '../../git/service';
import { childRosterDirFor, stepChildAllow } from '../../pi/child-agents';
import {
  isNoticeSignal,
  isQuestionAnsweredSignal,
  noticeFromUiRequest,
  questionFromUiRequest,
} from '../../pi/session-signals';
import { issueSessionDir, sessionDisplayName } from '../../pi/session-paths';
import { iterationTarget, type StepAgentInfo } from '../../pi/session-registry';
import { stallRecoveries } from '../../pi/stall-recovery';
import { stepExcludeTools, readOnlyStep, roundStep, stepSkills } from '../../pi/tool-policy';
import { STEP_SYSTEM_APPEND, buildStepPrompt, type PrTarget } from '../prompts';
import { runStagedResolve } from '../staged-resolve';
import {
  withAgentStallGuard,
  withAgentTimeout,
} from '../timeout';
import { stepEvent, stepStatusEvent, streamEvent } from '../sse-events';
import type { WorkflowDeps } from './contracts';
import type { RunIterationInput } from './contracts';
import { SSEStream } from '@issue-resolver/shared';

export interface StepExecutionPlan {
  deps: WorkflowDeps;
  input: RunIterationInput;
  steps: PipelineStep[];
  prTargets: PrTarget[];
  containerName: string;
  workspaceHostDir: string;
  workspaceContainerPath: string;
  repoPaths: string[];
  maxExecutors: number;
  agentTimeoutMs: number;
  agentStallMs: number;
}

export interface StepExecutionRequest {
  step: PipelineStep;
  stepRun: StepRun;
  attempt: number;
  feedback: string | null;
  refinedPlan: string | null;
  refinedExecution: ExecutionPlan | null;
  model?: string;
  thinkingLevel?: string;
  autonomous?: boolean;
  resumeWorkers?: boolean;
  resolveScenarios?: StepReportScenario[];
}

export interface StepExecutionOutcome {
  result: StepExecutionResult;
  agentWorkingDir: string;
}

async function changeDigestOf(
  git: WorkflowDeps['git'],
  repoPaths: string[],
): Promise<RepoChangeDigest[]> {
  if (repoPaths.length === 0) return [];
  try {
    return await git.changeDigest(repoPaths);
  } catch (error) {
    console.error('workflow: change digest failed, prompt without it', error);
    return [];
  }
}

export async function executeStepAgent(
  plan: StepExecutionPlan,
  request: StepExecutionRequest,
): Promise<StepExecutionOutcome> {
  const { deps, input } = plan;
  const { issue, iteration } = input;
  const { step, stepRun } = request;
  const agentWorkingDir = deps.local
    ? plan.workspaceHostDir
    : plan.workspaceContainerPath;
  const stateDigest = await changeDigestOf(deps.git, plan.repoPaths);
  const promptContext = {
    issueTitle: issue.title,
    description: input.description ?? '',
    jiraText: input.jiraText ?? null,
    context: iteration.context,
    reviewContext: iteration.review_context ?? '',
    feedback: request.feedback,
    repoPaths: plan.repoPaths,
    desiredResult: issue.desiredResult,
    previousOutcome: input.previousOutcome,
    attachmentPaths: input.attachmentPaths ?? [],
    pipelineSteps: plan.steps,
    devServerPort: input.devServerPort ?? null,
    credentials: input.credentials ?? null,
    prTargets: plan.prTargets,
    workerCount: iteration.worker_count ?? undefined,
    stateDigest,
    workingDir: agentWorkingDir,
    attempt: request.attempt,
    resolveScenarios: request.resolveScenarios,
  };
  let stepActivity = 0;
  const runOptions = {
    model: request.model,
    thinkingLevel: request.thinkingLevel,
    cwd: agentWorkingDir,
    childAllow: stepChildAllow(step),
    childRosterDir: childRosterDirFor(dirname(agentWorkingDir)),
    iterationId: iteration.id,
    issueId: issue.id,
    registry: deps.control,
    timeoutMs: plan.agentTimeoutMs,
    sessionDir: issueSessionDir(issue.id),
    systemAppend: STEP_SYSTEM_APPEND,
    readOnly: readOnlyStep(step),
    round: roundStep(step) && !request.autonomous,
    autonomous: request.autonomous,
    skills: stepSkills(step),
    sessionName: sessionDisplayName({
      step,
      issueId: issue.id,
      attempt: stepRun.attempt,
    }),
    onStdout: (chunk: string, agent?: StepAgentInfo) => {
      stepActivity += 1;
      deps.sse.publish(
        streamEvent(issue.id, iteration.id, stepRun.id, SSEStream.stdout, chunk, agent?.id),
      );
    },
    onStderr: (chunk: string, agent?: StepAgentInfo) => {
      stepActivity += 1;
      deps.sse.publish(
        streamEvent(issue.id, iteration.id, stepRun.id, SSEStream.stderr, chunk, agent?.id),
      );
    },
    onEvent: (event: PiLiveEvent, agent?: StepAgentInfo) => {
      stepActivity += 1;
      deps.sse.publish(
        stepEvent(issue.id, iteration.id, stepRun.id, event, agent?.id),
      );
      const persist = (
        domain: SessionQuestionEvent | SessionNoticeEvent,
      ): void => {
        void deps.store
          .appendStepRunEvent(stepRun.id, domain)
          .catch((error) =>
            console.error('workflow: failed to persist domain event', error),
          );
      };
      if (isNoticeSignal(event)) {
        persist(event);
        return;
      }
      if (isQuestionAnsweredSignal(event)) {
        deps.onQuestionStatus?.(TaskStatus.running);
        return;
      }
      const question = questionFromUiRequest(event);
      if (question) {
        deps.onQuestionStatus?.(TaskStatus.question);
        persist(question);
        return;
      }
      const notice = noticeFromUiRequest(event);
      if (notice) persist(notice);
    },
  };

  const topology =
    step === PipelineStep.resolve
      ? planExecutionMode(request.refinedExecution)
      : ExecutionMode.single;
  const onWorkerStart = (
    item: WorkerTask,
    total: number,
    agent: StepAgentInfo,
  ): void =>
    deps.sse.publish(
      streamEvent(
        issue.id,
        iteration.id,
        stepRun.id,
        SSEStream.system,
        `worker ${item.index + 1}/${total}: ${item.task}`,
        agent.id,
      ),
    );

  const onStageStart = (executors: number): void =>
    deps.sse.publish(
      stepStatusEvent(issue.id, stepRun.id, StepRunStatus.running, {
        iterationId: iteration.id,
        step,
        model: request.model ?? null,
        executors,
      }),
    );

  const stagedOptions = {
    ...runOptions,
    excludeTools: stepExcludeTools(),
    stepRunId: stepRun.id,
    onWorkerStart,
    onStageStart,
    hostWorkspaceDir: plan.workspaceHostDir,
    resumeWorkers: request.resumeWorkers,
    iterationNumber: iteration.number,
  };
  const soloStepOptions = { ...runOptions, excludeTools: stepExcludeTools() };

  let agentRun: Promise<StepExecutionResult>;
  if (topology === ExecutionMode.stages) {
    const execution = request.refinedExecution;
    if (execution === null) {
      throw new Error(
        'workflow: staged resolve has no refined execution plan',
      );
    }
    agentRun = runStagedResolve(
      deps.pi,
      {
        containerName: plan.containerName,
        execution,
        maxExecutors: plan.maxExecutors,
        ...promptContext,
        refinedPlan: request.refinedPlan,
      },
      stagedOptions,
    );
  } else {
    agentRun = withAgentTimeout(
      deps.pi.run(
        plan.containerName,
        buildStepPrompt({
          step,
          ...promptContext,
          refinedPlan: request.refinedPlan,
          autonomous: request.autonomous,
        }),
        {
          ...soloStepOptions,
          stepRunId: stepRun.id,
          sessionId: SessionAddress.forStepRun(stepRun.id).toString(),
        },
      ),
      plan.agentTimeoutMs,
      `${step} agent`,
    );
  }

  const result = await withAgentStallGuard(agentRun, {
    stallMs: plan.agentStallMs,
    label: `${step} agent`,
    activity: () => stepActivity,
    recover: stallRecoveries({
      control: deps.control,
      target: iterationTarget(iteration.id),
      graceMs: plan.agentStallMs,
    }),
    onStall: () => {
      void deps.control?.send(iterationTarget(iteration.id), {
        type: 'abort_retry',
      });
      deps.control?.abortByIteration(iteration.id);
    },
  });

  return { result, agentWorkingDir };
}