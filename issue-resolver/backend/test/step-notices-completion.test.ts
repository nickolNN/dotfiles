import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PipelineStep,
  SessionNoticeLevel,
  StepReportStatus,
  StepRunStatus,
  type Iteration,
  type SSEEvent,
  type StepExecutionResult,
  type StepRun,
} from '@issue-resolver/shared';
import { createDb } from '../src/db/client';
import { iterations, issues } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import { dbStepRunStore } from '../src/workflow/db-adapters';
import type {
  RunIterationInput,
  WorkflowDeps,
} from '../src/workflow/iteration/contracts';
import { recordStepCompletion } from '../src/workflow/iteration/step-completion';
import {
  createStepRun,
  getStepRun,
} from '../src/repositories/step-runs.repo';
import { listStepNotices } from '../src/repositories/step-notices.repo';

const REPO_URL = 'https://example.com/app.git';
const REPO_PATH = '/tmp/ws/app';

const iteration: Iteration = {
  id: 'it-1',
  issue_id: 'issue-1',
  number: 1,
  context: '',
  review_context: '',
  is_review_need: false,
  steps: [PipelineStep.devops],
  status: 'running',
  created_at: '2026-12-25T00:00:00Z',
  updated_at: '2026-12-25T00:00:00Z',
};

function makeInput(createMr: boolean): RunIterationInput {
  return {
    issue: { id: 'issue-1', title: 'T', pipelineSteps: [PipelineStep.devops] },
    iteration,
    repositories: [
      {
        id: 'repo-1',
        repository_url: REPO_URL,
        base_branch: 'main',
        create_mr: createMr,
      },
    ],
  } as RunIterationInput;
}

function noticeTexts(events: SSEEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type !== 'step_event') return [];
    const data = JSON.parse(event.data) as {
      type: string;
      level?: string;
      message?: string;
    };
    if (data.type !== 'notice') return [];
    return [`${data.level}: ${data.message}`];
  });
}

async function harness(step: PipelineStep) {
  const db = createDb(':memory:');
  db.insert(issues)
    .values({
      id: 'issue-1',
      title: 'T',
      pipeline_steps: [step],
      status: 'running',
      created_at: '2026-12-25T00:00:00Z',
      updated_at: '2026-12-25T00:00:00Z',
    })
    .run();
  db.insert(iterations)
    .values({
      id: 'it-1',
      issue_id: 'issue-1',
      number: 1,
      steps: [step],
      status: 'running',
      created_at: '2026-12-25T00:00:00Z',
      updated_at: '2026-12-25T00:00:00Z',
    })
    .run();
  const sse = new InMemorySseHub();
  const events: SSEEvent[] = [];
  sse.subscribeGlobal((event) => events.push(event));
  const git = new FakeGitService();
  const deps: WorkflowDeps = {
    container: new FakeContainerController(),
    git,
    pi: new FakePiRunner(),
    sse,
    mr: new FakeMrClient(),
    control: new InMemoryStepSessionRegistry(),
    store: dbStepRunStore(db),
  };
  const run = await createStepRun(db, {
    issueId: 'issue-1',
    iterationId: 'it-1',
    step,
    attempt: 1,
    context: '',
  });
  const result = {
    step,
    exitCode: 0,
    report: { status: StepReportStatus.pass, summary: 'ok' },
    stdout: '',
    stderr: '',
  } as StepExecutionResult;
  return { db, deps, git, events, run, result };
}

describe('recordStepCompletion — notices persisted and re-published', () => {
  it('devops audit errors: notices в step_notices, SSE re-publish, статус failed', async () => {
    const { db, deps, git, events, run, result } = await harness(PipelineStep.devops);
    git.trackedChangesByPath[REPO_PATH] = ['src/a.ts'];

    const finalStatus = await recordStepCompletion({
      deps,
      input: makeInput(false),
      step: PipelineStep.devops,
      stepRun: run,
      status: StepRunStatus.success,
      workspaceHostDir: mkdtempSync(join(tmpdir(), 'ir-notices-')),
      repoWorkspaces: [{ repoUrl: REPO_URL, path: REPO_PATH, branch: 'main' }],
      result,
      report: result.report,
    });

    expect(finalStatus).toBe(StepRunStatus.failed);
    expect((await getStepRun(db, run.id))?.status).toBe(StepRunStatus.failed);

    const notices = listStepNotices(db, run.id);
    expect(notices).toHaveLength(1);
    expect(notices[0].level).toBe(SessionNoticeLevel.error);
    expect(notices[0].message).toContain('src/a.ts');

    const published = noticeTexts(events);
    expect(published).toHaveLength(1);
    expect(published[0]).toBe(`error: ${notices[0].message}`);
  });

  it('pr без create_mr: warning notice персистится и публикуется, статус success', async () => {
    const { db, deps, events, run, result } = await harness(PipelineStep.pr);

    const finalStatus = await recordStepCompletion({
      deps,
      input: makeInput(false),
      step: PipelineStep.pr,
      stepRun: run,
      status: StepRunStatus.success,
      workspaceHostDir: mkdtempSync(join(tmpdir(), 'ir-notices-')),
      repoWorkspaces: [{ repoUrl: REPO_URL, path: REPO_PATH, branch: 'main' }],
      result,
      report: result.report,
    });

    expect(finalStatus).toBe(StepRunStatus.success);

    const notices = listStepNotices(db, run.id);
    expect(notices).toHaveLength(1);
    expect(notices[0].level).toBe(SessionNoticeLevel.warning);
    expect(notices[0].message).toContain('create_mr = false');

    const published = noticeTexts(events);
    expect(published).toEqual([`warning: ${notices[0].message}`]);
  });

  it('чистый прогон: notices пусты', async () => {
    const { db, deps, events, run, result } = await harness(PipelineStep.devops);

    const finalStatus = await recordStepCompletion({
      deps,
      input: makeInput(false),
      step: PipelineStep.devops,
      stepRun: run as StepRun,
      status: StepRunStatus.success,
      workspaceHostDir: mkdtempSync(join(tmpdir(), 'ir-notices-')),
      repoWorkspaces: [{ repoUrl: REPO_URL, path: REPO_PATH, branch: 'main' }],
      result,
      report: result.report,
    });

    expect(finalStatus).toBe(StepRunStatus.success);
    expect(listStepNotices(db, run.id)).toEqual([]);
    expect(noticeTexts(events)).toEqual([]);
  });
});