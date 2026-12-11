import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PipelineStep, type Iteration, type StepRun } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import type { PiRunOptions } from '../src/pi/runner';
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

function planFor(dir: string, step: PipelineStep, seen: PiRunOptions[]): StepExecutionPlan {
  const deps = {
    local: true,
    sse: new InMemorySseHub(),
    store: {
      appendStepRunEvent: async () => undefined,
      updateStepRun: async (id: string) => ({ id }),
    },
    pi: {
      run: async (_container: string, _prompt: string, options?: PiRunOptions) => {
        seen.push(options ?? {});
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

function run(dir: string, step: PipelineStep, seen: PiRunOptions[]): Promise<unknown> {
  return executeStepAgent(planFor(dir, step, seen), requestFor(step));
}

describe('step roster wiring', () => {
  it('hands the step its own allow-list and the shared roster directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-wiring-'));
    const seen: PiRunOptions[] = [];

    await run(dir, PipelineStep.resolve, seen);

    expect(seen).toHaveLength(1);
    expect(seen[0].childAllow).toBe('ir-viewer,ir-worker');
    expect(seen[0].childRosterDir).toBe(join(dirname(dir), '.child-roster'));
  });

  it('gives a read-only step an allow-list without a writing worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-wiring-'));
    const seen: PiRunOptions[] = [];

    await run(dir, PipelineStep.review, seen);

    expect(seen[0].childAllow).toBe('ir-viewer,ir-standards,ir-spec');
    expect(seen[0].childAllow?.split(',')).not.toContain('ir-worker');
  });

  it('writes nothing into the task folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-wiring-'));
    const seen: PiRunOptions[] = [];

    await run(dir, PipelineStep.resolve, seen);
    await run(dir, PipelineStep.review, seen);

    expect(existsSync(join(dir, '.pi'))).toBe(false);
    expect(existsSync(join(dir, '.child-roster'))).toBe(false);
  });

  it('points every step of every task at one shared roster', async () => {
    const root = mkdtempSync(join(tmpdir(), 'roster-wiring-shared-'));
    const seen: PiRunOptions[] = [];

    await run(join(root, 'issue-1'), PipelineStep.resolve, seen);
    await run(join(root, 'issue-2'), PipelineStep.review, seen);

    expect(seen[0].childRosterDir).toBe(seen[1].childRosterDir);
    expect(seen[0].childRosterDir).toBe(join(root, '.child-roster'));
  });
});