import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExecutionPlan,
  PipelineStep,
  SSEEvent,
  StepExecutionResult,
} from '@issue-resolver/shared';
import {
  ExecutionMode,
  StepReportStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import { runIssueIteration } from '../src/workflow/run-iteration.service';

const NOW = '2026-06-01T00:00:00.000Z';
const STEPS: PipelineStep[] = ['refine', 'resolve'];

const passResolve = (): StepExecutionResult => ({
  step: 'resolve',
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: 'resolve ok' },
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
  root = mkdtempSync(join(tmpdir(), 'issue-resolver-stage-width-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function reportedWidths(
  plan: ExecutionPlan,
  resolveAgentCount: number,
): Promise<number[]> {
  const db = createDb(':memory:');
  const issueId = randomUUID();
  const iterationId = randomUUID();

  db.insert(issues)
    .values({
      id: issueId,
      title: 'Ширина стадии',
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

  const pi = new FakePiRunner();
  const sse = new InMemorySseHub();
  const seen: SSEEvent[] = [];
  sse.subscribeGlobal((event) => seen.push(event));

  pi.enqueue(refineWithPlan(plan));
  for (let i = 0; i < resolveAgentCount; i += 1) pi.enqueue(passResolve());

  const result = await runIssueIteration(
    db,
    {
      container: new FakeContainerController(),
      git: new FakeGitService(),
      mr: new FakeMrClient(),
      pi,
      sse,
      control: new InMemoryStepSessionRegistry(),
      workspaceRoot: root,
    },
    {
      issue: { id: issueId, title: 'Ширина стадии', pipelineSteps: STEPS },
      iteration: {
        id: iterationId,
        issueId,
        number: 1,
        context: 'контекст итерации',
        steps: STEPS,
      },
      repositories: [],
      repoWorkspaces: [],
    },
  );

  expect(result).toEqual({ iterationStatus: 'completed', needsInput: false });

  const widths: number[] = [];
  for (const event of seen) {
    if (event.type !== 'step_status' || typeof event.data !== 'string') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    const executors = (parsed as { executors?: unknown }).executors;
    if (typeof executors === 'number') widths.push(executors);
  }
  return widths;
}

describe('ширина стадии доезжает до наблюдателя', () => {
  it('волна: одна стадия сообщает своё число исполнителей', async () => {
    const widths = await reportedWidths(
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

    expect(widths).toEqual([2]);
  });

  it('stages: каждая стадия сообщает свою ширину по порядку', async () => {
    const widths = await reportedWidths(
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

    expect(widths).toEqual([2, 1]);
  });

  it('single: ширина не сообщается, наблюдатель считает одного агента', async () => {
    const widths = await reportedWidths(
      { mode: ExecutionMode.single, rationale: 'one agent' },
      1,
    );

    expect(widths).toEqual([]);
  });
});
