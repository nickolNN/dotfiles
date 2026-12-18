import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChangeClass, StepExecutionResult } from '@issue-resolver/shared';
import {
  PipelineStep,
  StepReportStatus,
  StepRunStatus,
  TaskStatus,
} from '@issue-resolver/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { issues, iterations, stepRuns } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import { runIssueIteration } from '../src/workflow/run-iteration.service';

const NOW = '2026-12-16T00:00:00.000Z';
const STEPS: PipelineStep[] = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
  PipelineStep.test,
  PipelineStep.pr,
];

const ok = (
  step: PipelineStep,
  changeClass?: ChangeClass,
): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: {
    status: StepReportStatus.pass,
    summary: `${step} ok`,
    ...(changeClass ? { changeClass } : {}),
  },
  stdout: '',
  stderr: '',
});

const refineOk: StepExecutionResult = {
  ...ok(PipelineStep.refine),
  report: {
    status: StepReportStatus.pass,
    summary: 'plan',
    execution: { mode: 'single', rationale: 'one' },
  },
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'issue-resolver-change-class-skip-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function runWithResolve(
  resolveResult: StepExecutionResult,
  tail: StepExecutionResult[],
) {
  const db = createDb(':memory:');
  const issueId = randomUUID();
  const iterationId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'change class skip',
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
      context: 'ctx',
      review_context: '',
      is_review_need: false,
      steps: STEPS,
      status: TaskStatus.pending,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();

  const pi = new FakePiRunner();
  for (const r of [refineOk, resolveResult, ...tail]) pi.enqueue(r);

  const outcome = await runIssueIteration(
    db,
    {
      container: new FakeContainerController(),
      git: new FakeGitService(),
      mr: new FakeMrClient(),
      pi,
      sse: new InMemorySseHub(),
      control: new InMemoryStepSessionRegistry(),
      workspaceRoot: root,
    },
    {
      issue: { id: issueId, title: 'change class skip', pipelineSteps: STEPS },
      iteration: {
        id: iterationId,
        issueId,
        number: 1,
        context: 'ctx',
        steps: STEPS,
      },
      repositories: [],
      repoWorkspaces: [],
    },
  );

  const rows = db
    .select({
      step: stepRuns.step,
      status: stepRuns.status,
      feedback: stepRuns.feedback,
    })
    .from(stepRuns)
    .all();
  return { outcome, rows, pi };
}

describe('resolve changeClass gates downstream verification', () => {
  it('none: review/test/pr are written as skipped without spawning', async () => {
    const { outcome, rows, pi } = await runWithResolve(
      ok(PipelineStep.resolve, 'none'),
      [],
    );

    expect(outcome.iterationStatus).toBe(TaskStatus.completed);
    for (const step of [
      PipelineStep.review,
      PipelineStep.test,
      PipelineStep.pr,
    ]) {
      const row = rows.find((r) => r.step === step);
      expect(row?.status).toBe(StepRunStatus.skipped);
      expect(row?.feedback).toContain('changeClass=none');
    }
    expect(rows.filter((r) => r.status === StepRunStatus.skipped)).toHaveLength(
      3,
    );
    const spawned = pi.calls
      .filter(
        (c) =>
          c.prompt.startsWith('Pipeline step:') &&
          !c.prompt.startsWith('Pipeline step: report.'),
      )
      .map((c) => c.prompt.split('\n')[0]);
    expect(spawned).toEqual([
      'Pipeline step: refine.',
      'Pipeline step: resolve.',
    ]);
  });

  it('code: every verification step still spawns', async () => {
    const { outcome, rows, pi } = await runWithResolve(
      ok(PipelineStep.resolve, 'code'),
      [ok(PipelineStep.review), ok(PipelineStep.test), ok(PipelineStep.pr)],
    );

    expect(outcome.iterationStatus).toBe(TaskStatus.completed);
    expect(rows.filter((r) => r.status === StepRunStatus.skipped)).toHaveLength(
      0,
    );
    const spawned = pi.calls
      .filter(
        (c) =>
          c.prompt.startsWith('Pipeline step:') &&
          !c.prompt.startsWith('Pipeline step: report.'),
      )
      .map((c) => c.prompt.split('\n')[0]);
    expect(spawned).toEqual(STEPS.map((step) => `Pipeline step: ${step}.`));
  });
});