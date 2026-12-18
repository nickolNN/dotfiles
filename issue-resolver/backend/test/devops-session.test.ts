import { randomUUID } from 'node:crypto';
import {
  PipelineStep,
  StepRunStatus,
  SyntheticDevopsContext,
} from '@issue-resolver/shared';
import type { SSEEvent } from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/client';
import { issues, stepOutputs, stepRuns } from '../src/db/schema';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { getLatestSyntheticDevopsRun } from '../src/repositories/step-runs.repo';
import { syntheticDevopsNotice } from '../src/routes/issues/latest-run';
import { InMemorySseHub } from '../src/sse/hub';
import type { SseHub } from '../src/sse/hub';
import {
  finishDevopsSession,
  startDevopsSession,
} from '../src/workflow/devops-session';

const NOW = '2026-06-01T00:00:00.000Z';

class ThrowingPublishHub extends InMemorySseHub {
  override publish(_event: SSEEvent): void {
    throw new Error('SSE writer offline');
  }
}

function seedIssue(db: Db): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Старт сессии DevOps',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return issueId;
}

function rowsOf(db: Db, issueId: string) {
  return db
    .select({
      status: stepRuns.status,
      step: stepRuns.step,
      context: stepRuns.context,
      feedback: stepRuns.feedback,
    })
    .from(stepRuns)
    .where(eq(stepRuns.issue_id, issueId))
    .all();
}

function start(
  db: Db,
  sse: SseHub,
  issueId: string,
  context: string,
) {
  return startDevopsSession(
    db,
    { sse, control: new InMemoryStepSessionRegistry(), devopsModel: 'gpt-test' },
    {
      issueId,
      sessionId: `issue.${issueId}.devops`,
      context,
      enabled: true,
    },
  );
}

describe('startDevopsSession — своя строка закрывается тем, кто её создал', () => {
  it('бросок после создания строки помечает её failed с настоящей причиной', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);

    await expect(
      start(db, new ThrowingPublishHub(), issueId, SyntheticDevopsContext.repos_edited),
    ).rejects.toThrow('SSE writer offline');

    const rows = rowsOf(db, issueId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: StepRunStatus.failed,
      step: PipelineStep.devops,
      context: SyntheticDevopsContext.repos_edited,
    });
    expect(rows[0].feedback).toContain('SSE writer offline');
  });

  it('open-строки не остаётся, и notice отдаёт причину отказа старта', async () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);

    await expect(
      start(db, new ThrowingPublishHub(), issueId, SyntheticDevopsContext.repos_edited),
    ).rejects.toThrow();

    const open = rowsOf(db, issueId).filter(
      (row) =>
        row.status === StepRunStatus.pending ||
        row.status === StepRunStatus.running,
    );

    expect(open).toEqual([]);
    expect(
      syntheticDevopsNotice(await getLatestSyntheticDevopsRun(db, issueId)),
    ).toMatchObject({
      context: SyntheticDevopsContext.repos_edited,
      feedback: expect.stringContaining('SSE writer offline'),
      status: StepRunStatus.failed,
    });
  });

  it('успешный старт оставляет строку running, а закрывает её только finish', async () => {
    const db = createDb(':memory:');
    const sse = new InMemorySseHub();
    const issueId = seedIssue(db);

    const handle = await start(db, sse, issueId, 'manual');

    expect(handle).not.toBeNull();
    expect(rowsOf(db, issueId)).toEqual([
      {
        status: StepRunStatus.running,
        step: PipelineStep.devops,
        context: 'manual',
        feedback: null,
      },
    ]);

    await finishDevopsSession(db, { sse }, handle, {
      issueId,
      status: StepRunStatus.success,
      summary: 'DevOps: 1/1 репозиториев',
      feedback: null,
    });

    expect(rowsOf(db, issueId)[0]?.status).toBe(StepRunStatus.success);
  });
});

function outputEvents(db: Db, stepRunId: string): unknown[] {
  const row = db
    .select({ events: stepOutputs.events })
    .from(stepOutputs)
    .where(eq(stepOutputs.step_run_id, stepRunId))
    .get();
  return row ? (JSON.parse(row.events) as unknown[]) : [];
}

describe('finishDevopsSession — транскрипт переиспользуемой сессии', () => {
  it('завершённый no-op прогон наследует транскрипт той же сессии, а не пустой лог', async () => {
    const db = createDb(':memory:');
    const sse = new InMemorySseHub();
    const issueId = seedIssue(db);

    const first = await start(db, sse, issueId, 'manual');
    first?.session.callbacks.onEvent({ type: 'text', text: 'devops transcript' });
    await finishDevopsSession(db, { sse }, first, {
      issueId,
      status: StepRunStatus.success,
      summary: 'DevOps: 1/1 репозиториев',
      feedback: null,
    });

    const second = await start(db, sse, issueId, 'post-prepare');
    await finishDevopsSession(db, { sse }, second, {
      issueId,
      status: StepRunStatus.success,
      summary: 'DevOps completed during workspace preparation',
      feedback: null,
    });

    const events = outputEvents(db, second!.stepRunId);
    expect(events.length).toBeGreaterThan(0);
    expect(events).toContainEqual({ type: 'text', text: 'devops transcript' });
  });

  it('собственные события прогона важнее унаследованного транскрипта', async () => {
    const db = createDb(':memory:');
    const sse = new InMemorySseHub();
    const issueId = seedIssue(db);

    const first = await start(db, sse, issueId, 'manual');
    first?.session.callbacks.onEvent({ type: 'text', text: 'old' });
    await finishDevopsSession(db, { sse }, first, {
      issueId,
      status: StepRunStatus.success,
      summary: 'DevOps: 1/1 репозиториев',
      feedback: null,
    });

    const second = await start(db, sse, issueId, 'manual');
    second?.session.callbacks.onEvent({ type: 'text', text: 'new' });
    await finishDevopsSession(db, { sse }, second, {
      issueId,
      status: StepRunStatus.success,
      summary: 'DevOps: 1/1 репозиториев',
      feedback: null,
    });

    expect(outputEvents(db, second!.stepRunId)).toEqual([
      { type: 'text', text: 'new' },
    ]);
  });

  it('провальный no-op не наследует чужой успешный транскрипт', async () => {
    const db = createDb(':memory:');
    const sse = new InMemorySseHub();
    const issueId = seedIssue(db);

    const first = await start(db, sse, issueId, 'manual');
    first?.session.callbacks.onEvent({ type: 'text', text: 'old' });
    await finishDevopsSession(db, { sse }, first, {
      issueId,
      status: StepRunStatus.success,
      summary: 'DevOps: 1/1 репозиториев',
      feedback: null,
    });

    const second = await start(db, sse, issueId, 'post-prepare');
    await finishDevopsSession(db, { sse }, second, {
      issueId,
      status: StepRunStatus.failed,
      summary: 'Workspace preparation failed',
      feedback: 'boom',
    });

    expect(outputEvents(db, second!.stepRunId)).toEqual([]);
  });
});
