import { randomUUID } from 'node:crypto';
import { parseSessionStats, PipelineStep, type SessionNoticeEvent, type SessionQuestionEvent, type SessionStats, type StepOutput, type StepRun, StepRunStatus, type StepRunWithLog } from '@issue-resolver/shared';
import { and, asc, count, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { SYNTHETIC_DEVOPS_CONTEXTS } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { nowIso, parseJsonColumn } from '../db/rows';
import { iterations, stepOutputs, stepRuns } from '../db/schema';
import {
  listStepQuestions,
  listStepQuestionsForRun,
} from './step-questions.repo';
import { recordStepNotice } from './step-notices.repo';
import { recordStepDomainEvent } from './step-domain-events.repo';
import { findSessionFile } from '../pi/session-file';

function issueIdOfIteration(db: Db, iterationId: string): string | null {
  const row = db
    .select({ issue_id: iterations.issue_id })
    .from(iterations)
    .where(eq(iterations.id, iterationId))
    .get();
  return row?.issue_id ?? null;
}

export interface CreateStepRunInput {
  issueId?: string;
  iterationId: string | null;
  step: PipelineStep;
  attempt: number;
  context: string;
}

export interface UpdateStepRunPatch {
  status?: StepRunStatus;
  feedback?: string | null;
}

export interface CreateStepOutputInput {
  stepRunId: string;
  report: string;
  screenshotsDir?: string | null;
  stdout?: string;
  stderr?: string;
  notices?: SessionNoticeEvent[];
  stats?: SessionStats | null;
}

function parseStats(raw: string | null): SessionStats | null {
  return parseJsonColumn(raw, (value) => parseSessionStats(value));
}

export function stepRunSessionId(row: StepRun): string {
  if (row.iteration_id === null) {
    return `issue.${row.issue_id}.${row.step}`;
  }
  return `run.${row.id}`;
}

const stepRunWithLogColumns = {
  id: stepRuns.id,
  issue_id: stepRuns.issue_id,
  iteration_id: stepRuns.iteration_id,
  step: stepRuns.step,
  attempt: stepRuns.attempt,
  status: stepRuns.status,
  context: stepRuns.context,
  feedback: stepRuns.feedback,
  created_at: stepRuns.created_at,
  updated_at: stepRuns.updated_at,
  stdout: stepOutputs.stdout,
  stderr: stepOutputs.stderr,
  stats: stepOutputs.stats,
  report: stepOutputs.report,
  screenshots_dir: stepOutputs.screenshots_dir,
};

type StepRunWithLogRow = StepRun & {
  stdout: string | null;
  stderr: string | null;
  stats: string | null;
  report: string | null;
  screenshots_dir: string | null;
};

function toStepRunWithLog(
  row: StepRunWithLogRow,
  questions: SessionQuestionEvent[],
): StepRunWithLog {
  return {
    ...row,
    stdout: row.stdout ?? '',
    stderr: row.stderr ?? '',
    sessionId: stepRunSessionId(row),
    questions,
    stats: parseStats(row.stats ?? null),
    report: row.report ?? null,
    screenshots_dir: row.screenshots_dir ?? null,
  };
}

function insertStepRun(
  db: Db,
  input: CreateStepRunInput,
  caller: string,
  status: StepRunStatus,
  feedback: string | null,
): StepRun {
  const now = nowIso();
  const issueId =
    input.issueId ??
    (input.iterationId ? issueIdOfIteration(db, input.iterationId) : null);
  if (!issueId) {
    throw new Error(`${caller}: issueId обязателен для прогона вне итерации`);
  }
  const row: StepRun = {
    id: randomUUID(),
    issue_id: issueId,
    iteration_id: input.iterationId,
    step: input.step,
    attempt: input.attempt,
    status,
    context: input.context,
    feedback,
    created_at: now,
    updated_at: now,
  };

  db.insert(stepRuns).values(row).run();
  return row;
}

export async function createStepRun(
  db: Db,
  input: CreateStepRunInput,
): Promise<StepRun> {
  return insertStepRun(db, input, 'createStepRun', StepRunStatus.pending, null);
}

export async function createFailedStepRun(
  db: Db,
  input: CreateStepRunInput,
  feedback: string,
): Promise<StepRun> {
  return insertStepRun(
    db,
    input,
    'createFailedStepRun',
    StepRunStatus.failed,
    feedback,
  );
}

export async function updateStepRun(
  db: Db,
  id: string,
  patch: UpdateStepRunPatch,
): Promise<StepRun> {
  const updates: Partial<StepRun> = { updated_at: nowIso() };
  if (patch.status !== undefined) updates.status = patch.status;
  if ('feedback' in patch) updates.feedback = patch.feedback ?? null;

  db.update(stepRuns).set(updates).where(eq(stepRuns.id, id)).run();

  const updated = db.select().from(stepRuns).where(eq(stepRuns.id, id)).get();
  if (!updated) {
    throw new Error(`Шаг не найден: ${id}`);
  }
  return updated;
}

export async function appendStepRunEvent(
  db: Db,
  stepRunId: string,
  event: SessionQuestionEvent | SessionNoticeEvent,
): Promise<void> {
  const existing = db
    .select({ iteration_id: stepRuns.iteration_id })
    .from(stepRuns)
    .where(eq(stepRuns.id, stepRunId))
    .get();

  if (existing) {
    recordStepDomainEvent(db, stepRunId, existing.iteration_id, event);
  }
}

export async function listStepRunsByIteration(
  db: Db,
  iterationId: string,
): Promise<StepRun[]> {
  return db
    .select()
    .from(stepRuns)
    .where(eq(stepRuns.iteration_id, iterationId))
    .orderBy(asc(stepRuns.created_at), asc(sql`rowid`))
    .all();
}

export async function getStepRun(db: Db, id: string): Promise<StepRun | null> {
  return db.select().from(stepRuns).where(eq(stepRuns.id, id)).get() ?? null;
}

export async function listStepRunsByIssue(
  db: Db,
  issueId: string,
): Promise<StepRun[]> {
  return db
    .select()
    .from(stepRuns)
    .where(eq(stepRuns.issue_id, issueId))
    .orderBy(asc(stepRuns.created_at), asc(sql`rowid`))
    .all();
}

export async function getLatestStepRunForIssue(
  db: Db,
  issueId: string,
  step: PipelineStep,
): Promise<StepRun | null> {
  return (
    db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.issue_id, issueId), eq(stepRuns.step, step)))
      .orderBy(desc(stepRuns.created_at), desc(sql`rowid`))
      .limit(1)
      .get() ?? null
  );
}

export async function getLatestDevopsRun(
  db: Db,
  issueId: string,
): Promise<StepRun | null> {
  const filters = [
    eq(stepRuns.issue_id, issueId),
    eq(stepRuns.step, PipelineStep.devops),
    notInArray(stepRuns.context, [...SYNTHETIC_DEVOPS_CONTEXTS]),
  ];
  return (
    db
      .select()
      .from(stepRuns)
      .where(and(...filters))
      .orderBy(desc(stepRuns.created_at), desc(sql`rowid`))
      .limit(1)
      .get() ?? null
  );
}

export async function previousDevopsSessionId(
  db: Db,
  issueId: string,
  excludeRunId: string,
  workspaceRoot?: string,
): Promise<string | null> {
  const previous = db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(
      and(
        eq(stepRuns.issue_id, issueId),
        eq(stepRuns.step, PipelineStep.devops),
        notInArray(stepRuns.context, [...SYNTHETIC_DEVOPS_CONTEXTS]),
        sql`${stepRuns.id} != ${excludeRunId}`,
      ),
    )
    .orderBy(desc(stepRuns.created_at), desc(sql`rowid`))
    .limit(1)
    .get();
  if (!previous) return null;
  const located = await findSessionFile({
    issueId,
    sessionId: `issue.${issueId}.${PipelineStep.devops}`,
    workspaceRoot,
  });
  return located?.sessionId ?? null;
}

export interface SyntheticDevopsRunRow {
  context: string;
  status: StepRunStatus;
  feedback: string | null;
  updated_at: string;
}

export async function getLatestSyntheticDevopsRun(
  db: Db,
  issueId: string,
): Promise<SyntheticDevopsRunRow | null> {
  const filters = [
    eq(stepRuns.issue_id, issueId),
    eq(stepRuns.step, PipelineStep.devops),
    inArray(stepRuns.context, [...SYNTHETIC_DEVOPS_CONTEXTS]),
  ];
  return (
    db
      .select({
        context: stepRuns.context,
        status: stepRuns.status,
        feedback: stepRuns.feedback,
        updated_at: stepRuns.updated_at,
      })
      .from(stepRuns)
      .where(and(...filters))
      .orderBy(desc(stepRuns.created_at), desc(sql`rowid`))
      .limit(1)
      .get() ?? null
  );
}

export async function createStepOutput(
  db: Db,
  input: CreateStepOutputInput,
): Promise<StepOutput> {
  const now = nowIso();
  const stats = input.stats ?? null;
  const row: Omit<StepOutput, 'stats'> & {
    stats: string | null;
  } = {
    id: randomUUID(),
    step_run_id: input.stepRunId,
    report: input.report,
    screenshots_dir: input.screenshotsDir ?? null,
    stdout: input.stdout ?? '',
    stderr: input.stderr ?? '',
    stats: stats ? JSON.stringify(stats) : null,
    created_at: now,
    updated_at: now,
  };

  db.insert(stepOutputs).values(row).run();
  for (const notice of input.notices ?? []) {
    recordStepNotice(db, input.stepRunId, notice);
  }
  return { ...row, stats };
}

export async function listStepRunsWithLog(
  db: Db,
  iterationId: string,
): Promise<StepRunWithLog[]> {
  const rows = db
    .select(stepRunWithLogColumns)
    .from(stepRuns)
    .leftJoin(stepOutputs, eq(stepRuns.id, stepOutputs.step_run_id))
    .where(eq(stepRuns.iteration_id, iterationId))
    .orderBy(asc(stepRuns.created_at), asc(sql`step_runs.rowid`))
    .all();

  const questionsByRun = listStepQuestions(db, iterationId);
  return rows.map((row) => toStepRunWithLog(row, questionsByRun.get(row.id) ?? []));
}

export async function getStepRunWithLog(
  db: Db,
  stepRunId: string,
): Promise<StepRunWithLog | null> {
  const row = db
    .select(stepRunWithLogColumns)
    .from(stepRuns)
    .leftJoin(stepOutputs, eq(stepRuns.id, stepOutputs.step_run_id))
    .where(eq(stepRuns.id, stepRunId))
    .get();

  return row
    ? toStepRunWithLog(row, listStepQuestionsForRun(db, stepRunId))
    : null;
}

export async function countStepRunsForIssueStep(
  db: Db,
  issueId: string,
  step: PipelineStep,
): Promise<number> {
  const row = db
    .select({ n: count() })
    .from(stepRuns)
    .where(and(eq(stepRuns.issue_id, issueId), eq(stepRuns.step, step)))
    .get();

  return row?.n ?? 0;
}
