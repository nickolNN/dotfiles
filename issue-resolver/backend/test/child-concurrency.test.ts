import { describe, expect, it } from 'vitest';
import { ExecutionMode, StepAgentRole } from '@issue-resolver/shared';
import { childConcurrencyFor } from '../src/pi/child-concurrency';
import { FakePiRunner } from '../src/pi/runner';
import { stepAgentEnv } from '../src/pi/rpc-runner';
import {
  runAgent,
  runWorkersParallel,
  type WorkerJob,
} from '../src/workflow/staged-resolve/agents';
import type {
  StagedResolveInput,
  StagedResolveOptions,
} from '../src/workflow/staged-resolve/types';

const input: StagedResolveInput = {
  containerName: 'issue-resolver-test',
  execution: { mode: ExecutionMode.single },
  issueTitle: 'title',
  description: 'description',
  jiraText: null,
  context: '',
  feedback: null,
  refinedPlan: null,
  repoPaths: [],
};

const options: StagedResolveOptions = {
  stepRunId: 'run-1',
  iterationId: 'iteration-1',
};

function job(index: number): WorkerJob {
  return {
    stepRunId: `run-${index}`,
    prompt: 'work',
    item: { index, task: `task ${index}` },
    agent: {
      id: `agent-${index}`,
      role: StepAgentRole.worker,
      index,
      label: `worker ${index}`,
    },
  };
}

function concurrencies(pi: FakePiRunner): (number | undefined)[] {
  return pi.calls.map((call) => call.options?.childConcurrency);
}

describe('childConcurrencyFor', () => {
  it('gives a lone agent the whole measured provider capacity', () => {
    expect(childConcurrencyFor(1)).toBe(4);
  });

  it('divides that capacity between concurrent executors', () => {
    expect(childConcurrencyFor(2)).toBe(2);
    expect(childConcurrencyFor(3)).toBe(1);
    expect(childConcurrencyFor(4)).toBe(1);
    expect(childConcurrencyFor(8)).toBe(1);
  });

  it('never returns zero, which would stall every delegation', () => {
    expect(childConcurrencyFor(0)).toBe(4);
    expect(childConcurrencyFor(-1)).toBe(4);
    expect(childConcurrencyFor(1.5)).toBe(4);
    expect(childConcurrencyFor(Number.NaN)).toBe(4);
  });
});

describe('stepAgentEnv child concurrency', () => {
  it('defaults to a lone agent, so a non-parallel step is not capped', () => {
    expect(stepAgentEnv({ PATH: '/usr/bin' }).PI_SUBAGENT_MAX_CONCURRENCY).toBe('4');
  });

  it('carries the declared share when one is given', () => {
    expect(
      stepAgentEnv({ PATH: '/usr/bin' }, undefined, undefined, false, 2)
        .PI_SUBAGENT_MAX_CONCURRENCY,
    ).toBe('2');
    expect(
      stepAgentEnv({ PATH: '/usr/bin' }, undefined, undefined, false, 1)
        .PI_SUBAGENT_MAX_CONCURRENCY,
    ).toBe('1');
  });
});

describe('staged resolve spawn wiring', () => {
  it('divides the capacity across a wave of four workers', async () => {
    const pi = new FakePiRunner();
    const jobs = [job(0), job(1), job(2), job(3)];

    await runWorkersParallel(pi, input, options, jobs, jobs.length);

    expect(concurrencies(pi)).toEqual([1, 1, 1, 1]);
  });

  it('gives each of two workers half', async () => {
    const pi = new FakePiRunner();
    const jobs = [job(0), job(1)];

    await runWorkersParallel(pi, input, options, jobs, jobs.length);

    expect(concurrencies(pi)).toEqual([2, 2]);
  });

  it('leaves an agent that runs alone uncapped', async () => {
    const pi = new FakePiRunner();

    await runAgent(pi, input, options, job(0));

    expect(concurrencies(pi)).toEqual([4]);
  });
});
