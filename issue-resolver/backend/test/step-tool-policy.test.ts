import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExecutionPlan,
  StepExecutionResult,
} from '@issue-resolver/shared';
import {
  ExecutionMode,
  PipelineStep,
  StepAgentRole,
  StepReportStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner, type PiRunCall } from '../src/pi/runner';
import { sessionArgs } from '../src/pi/rpc-spawn';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import {
  MEMORY_TOOL_PATTERNS,
  ROOM_TOOL_PATTERNS,
  readOnlyStep,
  stepExcludeTools,
} from '../src/pi/tool-policy';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import {
  runIssueIteration,
  type IterationRunDeps,
} from '../src/workflow/run-iteration.service';

const NOW = '2026-06-01T00:00:00.000Z';
const STEPS: PipelineStep[] = ['refine', 'resolve'];

const passResolve = (summary = 'resolve ok'): StepExecutionResult => ({
  step: 'resolve',
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary },
  stdout: '',
  stderr: '',
});

const refineWithPlan = (execution: ExecutionPlan): StepExecutionResult => ({
  step: 'refine',
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: 'plan', execution },
  stdout: '',
  stderr: '',
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'issue-resolver-tool-policy-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seedIteration(db: Db): { issueId: string; iterationId: string } {
  const issueId = randomUUID();
  const iterationId = randomUUID();

  db.insert(issues)
    .values({
      id: issueId,
      title: 'Политика инструментов шага',
      jira_issue_url: null,
      pipeline_steps: STEPS,
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();

  db.insert(iterations)
    .values({
      id: iterationId,
      issue_id: issueId,
      number: 1,
      context: 'контекст итерации',
      review_context: '',
      is_review_need: false,
      steps: STEPS,
      status: TaskStatus.pending,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();

  return { issueId, iterationId };
}

function makeDeps(workspaceRoot: string): {
  deps: IterationRunDeps;
  pi: FakePiRunner;
} {
  const pi = new FakePiRunner();
  const deps: IterationRunDeps = {
    container: new FakeContainerController(),
    git: new FakeGitService(),
    mr: new FakeMrClient(),
    pi,
    sse: new InMemorySseHub(),
    control: new InMemoryStepSessionRegistry(),
    workspaceRoot,
  };
  return { deps, pi };
}

async function runStepAgents(
  plan: ExecutionPlan,
  resolveAgentCount: number,
): Promise<PiRunCall[]> {
  const db = createDb(':memory:');
  const seeded = seedIteration(db);
  const { deps, pi } = makeDeps(root);

  pi.enqueue(refineWithPlan(plan));
  for (let i = 0; i < resolveAgentCount; i += 1) pi.enqueue(passResolve());

  const result = await runIssueIteration(db, deps, {
    issue: {
      id: seeded.issueId,
      title: 'Политика инструментов шага',
      pipelineSteps: STEPS,
    },
    iteration: {
      id: seeded.iterationId,
      issueId: seeded.issueId,
      number: 1,
      context: 'контекст итерации',
      steps: STEPS,
    },
    repositories: [],
    repoWorkspaces: [],
  });

  expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });

  const calls = pi.calls.filter(
    (call) => call.options?.iterationId !== undefined,
  );
  expect(calls).toHaveLength(resolveAgentCount + 1);
  return calls;
}

function expectRoomToolsExcluded(calls: PiRunCall[]): void {
  const expected = [...ROOM_TOOL_PATTERNS, ...MEMORY_TOOL_PATTERNS];
  expect(stepExcludeTools()).toEqual(expected);
  expect(stepExcludeTools()).toEqual(expect.arrayContaining(MEMORY_TOOL_PATTERNS));
  for (const call of calls) {
    expect(call.options?.excludeTools).toEqual(expected);
    const args = sessionArgs(call.options ?? {});
    const flag = args.indexOf('--exclude-tools');
    expect(flag).toBeGreaterThan(-1);
    expect(args[flag + 1]).toBe(expected.join(','));
  }
}

describe('readOnlyStep', () => {
  it('report — read-only, resolve — исполняет', () => {
    expect(readOnlyStep(PipelineStep.report)).toBe(true);
    expect(readOnlyStep(PipelineStep.resolve)).toBe(false);
  });
});

describe('room_* недоступен агенту шага в любой топологии', () => {
  it('single: агент resolve стартует с исключением room_*', async () => {
    const calls = await runStepAgents(
      { mode: ExecutionMode.single, rationale: 'one agent' },
      1,
    );

    expectRoomToolsExcluded(calls);
  });

  it('волна: исполнители и финальный координатор стартуют с исключением room_*', async () => {
    const calls = await runStepAgents(
      {
        mode: ExecutionMode.stages,
        stages: [
          {
            index: 1,
            name: 'Волна',
            task: 'весь объём',
            executors: 2,
            decomposition: ['backend', 'frontend'],
          },
        ],
        rationale: 'parallel',
      },
      3,
    );

    expect(calls.map((call) => call.options?.agent?.role)).toEqual([
      undefined,
      StepAgentRole.worker,
      StepAgentRole.worker,
      StepAgentRole.coordinator,
    ]);
    expectRoomToolsExcluded(calls);
  });

  it('stages: исполнители, координатор этапа и финальный lead стартуют с исключением room_*', async () => {
    const calls = await runStepAgents(
      {
        mode: ExecutionMode.stages,
        stages: [
          {
            index: 1,
            name: 'Фундамент',
            executors: 2,
            decomposition: ['backend', 'frontend'],
          },
          { index: 2, name: 'Интеграция', executors: 1 },
        ],
        rationale: 'mix',
      },
      5,
    );

    expect(calls.map((call) => call.options?.agent?.role)).toEqual([
      undefined,
      StepAgentRole.worker,
      StepAgentRole.worker,
      StepAgentRole.coordinator,
      StepAgentRole.worker,
      StepAgentRole.coordinator,
    ]);
    expectRoomToolsExcluded(calls);
  });
});
