import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepExecutionResult } from '@issue-resolver/shared';
import { PipelineStep, StepReportStatus, TaskStatus } from '@issue-resolver/shared';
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

const NOW = '2026-12-09T00:00:00.000Z';
const STEPS: PipelineStep[] = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
];

const ok = (step: string): StepExecutionResult => ({
  step: step as StepExecutionResult['step'],
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: `${step} ok` },
  stdout: '',
  stderr: '',
});

const refineOk: StepExecutionResult = {
  ...ok('refine'),
  report: {
    status: StepReportStatus.pass,
    summary: 'plan',
    execution: { mode: 'single', rationale: 'one' },
  },
};

const resolveFail: StepExecutionResult = {
  step: 'resolve',
  exitCode: 1,
  report: { status: StepReportStatus.fail, summary: 'assertion failed' },
  stdout: '',
  stderr: 'assertion failed',
};

const reviewFail: StepExecutionResult = {
  step: 'review',
  exitCode: 0,
  report: {
    status: StepReportStatus.fail,
    summary: 'one major',
    findings: [{ kind: 'defect', severity: 'major', title: 'stale tail' }],
  },
  stdout: '',
  stderr: '',
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'issue-resolver-attempt-numbering-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('attempt numbering survives self-retry plus a pipeline retry', () => {
  it('review fail after a resolve self-retry opens resolve attempt 3, not a UNIQUE crash', async () => {
    const db = createDb(':memory:');
    const issueId = randomUUID();
    const iterationId = randomUUID();
    db.insert(issues)
      .values({
        id: issueId,
        title: 'attempt numbering',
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
    for (const r of [
      refineOk,
      resolveFail,
      ok('resolve'),
      reviewFail,
      ok('resolve'),
      ok('review'),
    ])
      pi.enqueue(r);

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
        issue: { id: issueId, title: 'attempt numbering', pipelineSteps: STEPS },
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

    expect(outcome.iterationStatus).toBe(TaskStatus.completed);
    const rows = db
      .select({ step: stepRuns.step, attempt: stepRuns.attempt })
      .from(stepRuns)
      .all();
    const resolveAttempts = rows
      .filter((r) => r.step === 'resolve')
      .map((r) => r.attempt)
      .sort();
    expect(resolveAttempts).toEqual([1, 2, 3]);
    const reviewAttempts = rows
      .filter((r) => r.step === 'review')
      .map((r) => r.attempt)
      .sort();
    expect(reviewAttempts).toEqual([1, 2]);
  });
});
