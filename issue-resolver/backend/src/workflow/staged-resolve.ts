import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  NormalizedStage,
  SessionStats,
  StepExecutionResult,
  WorkerTask,
} from '@issue-resolver/shared';
import {
  DEFAULT_MAX_EXECUTORS,
  executionPlanProblem,
  planExecutionStages,
  sumSessionStats,
} from '@issue-resolver/shared';
import type { PiRunner } from '../pi/runner';
import type { WorkerSummary } from './prompts';
import {
  buildStageCoordinatorPrompt,
  buildStageSoloPrompt,
  buildStageWorkerPrompt,
  buildStagedFinalCoordinatorPrompt,
} from './prompts';
import { readStageOutcomes } from './stage-outcomes';
import { claimStageRun, stagePlanSignature } from './stage-run';
import {
  abortedResolveResult,
  completedWorkerSummary,
  coordinatorAgent,
  refusedResolveResult,
  runAgent,
  runWorkersParallel,
  stageOutcome,
  workerAgent,
  type WorkerJob,
} from './staged-resolve/agents';
import type { StagedResolveInput, StagedResolveOptions } from './staged-resolve/types';

export type { StagedResolveInput, StagedResolveOptions } from './staged-resolve/types';

function resumableWorkers(
  options: StagedResolveOptions,
  stage: NormalizedStage,
  workItems: WorkerTask[],
): Map<number, string> {
  const done = new Map<number, string>();
  if (options.resumeWorkers !== true || !options.hostWorkspaceDir) return done;
  for (const item of workItems) {
    const summary = completedWorkerSummary(
      options.hostWorkspaceDir,
      stage.index,
      item.index + 1,
    );
    if (summary !== null) done.set(item.index, summary);
  }
  return done;
}

export async function runStagedResolve(
  pi: PiRunner,
  input: StagedResolveInput,
  options: StagedResolveOptions,
): Promise<StepExecutionResult> {
  const maxExecutors = input.maxExecutors ?? DEFAULT_MAX_EXECUTORS;
  const problem = executionPlanProblem(input.execution, maxExecutors);
  if (problem) return refusedResolveResult(problem);
  const stages = planExecutionStages(input.execution, maxExecutors);
  const resumable = options.hostWorkspaceDir
    ? claimStageRun(
        options.hostWorkspaceDir,
        options.iterationId,
        stagePlanSignature(stages),
        stages.length,
      )
    : false;
  const resume = resumable
    ? readStageOutcomes(options.hostWorkspaceDir, stages)
    : { completed: [], resumeIndex: 1 };
  const outcomes: { stage: NormalizedStage; outcome: string }[] = [
    ...resume.completed,
  ];
  const allStats: SessionStats[] = [];
  const singleWave = stages.length === 1;
  let waveWorkers: WorkerSummary[] = [];

  const absorb = (result: StepExecutionResult): boolean => {
    if (result.stats) allStats.push(result.stats);
    return result.aborted === true;
  };

  const workerBrief = (stageIndex: number, worker: number): string | null => {
    if (!options.hostWorkspaceDir || options.iterationNumber == null) {
      return null;
    }
    try {
      const text = readFileSync(
        join(
          options.hostWorkspaceDir,
          'iterations',
          String(options.iterationNumber),
          `brief-s${stageIndex}-w${worker}.md`,
        ),
        'utf8',
      );
      return text.trim() ? text : null;
    } catch {
      return null;
    }
  };

  for (const stage of stages) {
    if (stage.index < resume.resumeIndex) continue;
    options.onStageStart?.(stage.executors, stage.index);
    if (stage.executors >= 2) {
      const workItems: WorkerTask[] = stage.decomposition.map(
        (task, index) => ({ index, task }),
      );
      const done = resumableWorkers(options, stage, workItems);
      const jobs: WorkerJob[] = workItems
        .filter((item) => !done.has(item.index))
        .map((item) => {
          const agent = workerAgent(options.stepRunId, item.index, stage);
          return {
            stepRunId: agent.id,
            agent,
            item,
            prompt: buildStageWorkerPrompt(
              {
                ...input,
                refinedPlan:
                  workerBrief(stage.index, item.index + 1) ?? input.refinedPlan,
              },
              stage,
              item,
              stage.executors,
              singleWave,
            ),
          };
        });

      const workers = await runWorkersParallel(
        pi,
        input,
        options,
        jobs,
        stage.executors,
      );
      for (const worker of workers) absorb(worker);
      if (workers.some((worker) => worker.aborted === true)) {
        return abortedResolveResult();
      }

      let ran = 0;
      const summaries: WorkerSummary[] = workItems.map((item) => {
        const kept = done.get(item.index);
        return {
          index: item.index + 1,
          summary:
            kept !== undefined
              ? kept
              : stageOutcome(
                  workers[ran++],
                  options.hostWorkspaceDir,
                  `.issue-stage-${stage.index}-worker-${item.index + 1}`,
                ),
        };
      });

      if (singleWave) {
        waveWorkers = summaries;
        continue;
      }

      const agent = coordinatorAgent(options.stepRunId, stage);
      const result = await runAgent(pi, input, options, {
        stepRunId: agent.id,
        agent,
        prompt: buildStageCoordinatorPrompt(input, stage, summaries),
      });
      if (absorb(result)) return abortedResolveResult();
      outcomes.push({
        stage,
        outcome: stageOutcome(
          result,
          options.hostWorkspaceDir,
          `.issue-stage-${stage.index}`,
        ),
      });
      continue;
    }

    const agent = workerAgent(options.stepRunId, 0, stage);
    const result = await runAgent(pi, input, options, {
      stepRunId: agent.id,
      agent,
      prompt: buildStageSoloPrompt(input, stage),
    });
    if (absorb(result)) return abortedResolveResult();
    outcomes.push({
      stage,
      outcome: stageOutcome(
        result,
        options.hostWorkspaceDir,
        `.issue-stage-${stage.index}`,
      ),
    });
  }

  const agent = coordinatorAgent(options.stepRunId);
  const result = await runAgent(pi, input, options, {
    stepRunId: agent.id,
    agent,
    prompt: buildStagedFinalCoordinatorPrompt(
      input,
      singleWave
        ? { kind: 'wave', workers: waveWorkers }
        : { kind: 'stages', outcomes },
    ),
  });
  const total = sumSessionStats([...allStats, result.stats]);
  return { ...result, stats: total };
}