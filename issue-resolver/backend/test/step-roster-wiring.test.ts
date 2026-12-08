import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineStep, type Iteration, type StepRun } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import { InMemorySseHub } from '../src/sse/hub';
import type { WorkflowDeps } from '../src/workflow/iteration/contracts';
import {
  executeStepAgent,
  type StepExecutionPlan,
  type StepExecutionRequest,
} from '../src/workflow/iteration/step-execution';

const stepRun = {
  id: 'run-1',
  issue_id: 'issue-1',
  iteration_id: 'iteration-1',
  attempt: 1,
} as unknown as StepRun;

const iteration = {
  id: 'iteration-1',
  context: '',
  review_context: null,
  worker_count: 1,
} as unknown as Iteration;

function planFor(dir: string, step: PipelineStep, seen: string[][]): StepExecutionPlan {
  const deps = {
    sse: new InMemorySseHub(),
    store: {
      appendStepRunEvent: async () => undefined,
      updateStepRun: async (id: string) => ({ id }),
    },
    pi: {
      run: async () => {
        seen.push(readdirSync(join(dir, '.pi', 'agents')).sort());
        return { step, exitCode: 0, report: null, stdout: '', stderr: '' };
      },
    },
  } as unknown as WorkflowDeps;
  return {
    deps,
    input: {
      issue: { id: 'issue-1', title: 'A task', pipelineSteps: [step] },
      iteration,
      repositories: [],
    },
    steps: [step],
    prTargets: [],
    containerName: 'issue-resolver-issue-1',
    workspaceHostDir: dir,
    workspaceContainerPath: '/workspaces/issue-1',
    repoPaths: [],
    maxExecutors: 1,
    agentTimeoutMs: 60_000,
    agentStallMs: 60_000,
  } as unknown as StepExecutionPlan;
}

function requestFor(step: PipelineStep): StepExecutionRequest {
  return {
    step,
    stepRun,
    attempt: 1,
    feedback: null,
    refinedPlan: null,
    refinedExecution: null,
  };
}

describe('step roster wiring', () => {
  it('has written the roster by the time the step agent is spawned', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-wiring-'));
    const seen: string[][] = [];
    await executeStepAgent(planFor(dir, PipelineStep.resolve, seen), requestFor(PipelineStep.resolve));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(['viewer.md', 'worker.md']);
  });

  it('spawns a review step with no writing worker on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-wiring-'));
    const seen: string[][] = [];
    await executeStepAgent(planFor(dir, PipelineStep.resolve, seen), requestFor(PipelineStep.resolve));
    await executeStepAgent(planFor(dir, PipelineStep.review, seen), requestFor(PipelineStep.review));

    expect(seen[1]).toEqual(['spec.md', 'standards.md', 'viewer.md']);
  });

  it('refuses to run a step that would inherit a stale writing child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-wiring-'));
    mkdirSync(join(dir, '.pi', 'agents', 'worker.md'), { recursive: true });
    const seen: string[][] = [];

    await expect(
      executeStepAgent(planFor(dir, PipelineStep.review, seen), requestFor(PipelineStep.review)),
    ).rejects.toThrow(/stale children remain/);
    expect(seen).toHaveLength(0);
  });

});
