import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { desc, eq } from 'drizzle-orm';
import { TaskStatus, parseStepReport } from '@issue-resolver/shared';
import type { StepReportFinding } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { nowIso } from '../db/rows';
import { iterations } from '../db/schema';
import { listStepRunsWithLog } from '../repositories/step-runs.repo';
import { readTextFileOrNull } from '../util/files';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../workspace/paths';
import {
  VERDICT_TEXT,
  buildEngineReport,
  readMergeRequestsChecked,
  referencedScreenshots,
} from './iteration-report-engine';
import { REPORT_JSON_FILE } from './report-render';
import { readPrompt } from './prompts/loader';

export interface ManagerPromptInput {
  issueId: string;
  issueTitle: string;
  description: string;
  repoPaths: string[];
  iterationId?: string;
  iterationNumber?: number;
  iterationStatus?: string;
}

const TERMINAL_ITERATION_STATUSES: string[] = [
  TaskStatus.completed,
  TaskStatus.failed,
  TaskStatus.cancelled,
];

function findingText(finding: StepReportFinding): string {
  return (
    finding.description || finding.title || finding.detail || finding.severity
  );
}

function latestIterationRow(db: Db, input: ManagerPromptInput) {
  if (input.iterationId) {
    return db
      .select()
      .from(iterations)
      .where(eq(iterations.id, input.iterationId))
      .get();
  }
  const rows = db
    .select()
    .from(iterations)
    .where(eq(iterations.issue_id, input.issueId))
    .orderBy(desc(iterations.number))
    .all();
  return (
    rows.find((row) => TERMINAL_ITERATION_STATUSES.includes(row.status)) ??
    rows[0]
  );
}

export async function buildManagerPrompt(
  db: Db,
  deps: { workspaceRoot?: string },
  input: ManagerPromptInput,
): Promise<string> {
  const hostDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    input.issueId,
  );
  const iteration = latestIterationRow(db, input);
  const number = input.iterationNumber ?? iteration?.number ?? 0;
  const status = input.iterationStatus ?? iteration?.status ?? TaskStatus.failed;
  const runs = iteration ? await listStepRunsWithLog(db, iteration.id) : [];
  const { links: mergeRequests, malformed: mergeRequestsMalformed } =
    readMergeRequestsChecked(hostDir);
  const { doc } = buildEngineReport({
    title: input.issueTitle,
    number,
    status,
    runs,
    mergeRequests,
    screenshots: referencedScreenshots(runs, hostDir),
    generatedAt: nowIso(),
  });

  mkdirSync(hostDir, { recursive: true });
  writeFileSync(
    join(hostDir, REPORT_JSON_FILE),
    `${JSON.stringify(doc, null, 2)}\n`,
    'utf8',
  );

  const stepBlocks: string[] = [];
  const narrativeBlocks: string[] = [];
  for (const run of runs) {
    const report = run.report ? parseStepReport(run.report) : null;
    if (report === null) continue;
    const lines = [`### ${run.step} — ${run.status}`, '', report.summary];
    if (report.changeClass) {
      lines.push('', `Change class: ${report.changeClass}.`);
    }
    if (report.findings && report.findings.length > 0) {
      lines.push('', 'Findings:');
      for (const finding of report.findings) {
        lines.push(`- [${finding.severity}] ${findingText(finding)}`);
      }
    }
    if (report.decisions && report.decisions.length > 0) {
      lines.push('', 'Decisions:');
      for (const decision of report.decisions) {
        lines.push(`- ${decision}`);
      }
    }
    stepBlocks.push(lines.join('\n'));

    const narrative = readTextFileOrNull(
      join(hostDir, 'iterations', String(number), `.${run.step}.md`),
    );
    if (narrative !== null && narrative.trim() !== '') {
      narrativeBlocks.push(
        `### iterations/${number}/.${run.step}.md\n\n${narrative.trim()}`,
      );
    }
  }

  const sections = [
    readPrompt('manager.md'),
    [
      '## Task',
      '',
      `Title: ${input.issueTitle}`,
      `Description: ${input.description.trim() || '(none)'}`,
      input.repoPaths.length > 0
        ? `Repositories: ${input.repoPaths.join(', ')}`
        : 'Repositories: (none)',
    ].join('\n'),
    [
      '## Verdict',
      '',
      `${VERDICT_TEXT[doc.verdict]} — iteration #${number}, status: ${status}.`,
      '',
      `Engine summary: ${doc.summary}`,
      ...(doc.changeClass !== null
        ? [`Change class: ${doc.changeClass}.`]
        : []),
    ].join('\n'),
    `## Steps\n\n${stepBlocks.length > 0 ? stepBlocks.join('\n\n') : '(no step reports)'}`,
  ];

  if (narrativeBlocks.length > 0) {
    sections.push(`## Narratives\n\n${narrativeBlocks.join('\n\n')}`);
  }
  const taskNotes = readTextFileOrNull(join(hostDir, 'TASK-NOTES.md'));
  if (taskNotes !== null && taskNotes.trim() !== '') {
    sections.push(`## TASK-NOTES.md\n\n${taskNotes.trim()}`);
  }
  if (doc.merge_requests.length > 0 || mergeRequestsMalformed) {
    const mrLines = ['## Merge requests', ''];
    if (mergeRequestsMalformed) {
      mrLines.push(
        '(result.json: merge_requests is malformed — unusable entries were skipped)',
      );
      if (doc.merge_requests.length > 0) mrLines.push('');
    }
    mrLines.push(
      ...doc.merge_requests.map((mr) => `- [${mr.title || mr.url}](${mr.url})`),
    );
    sections.push(mrLines.join('\n'));
  }
  if (doc.screenshots.length > 0) {
    sections.push(
      `## Screenshots\n\n${doc.screenshots.map((name) => `- screenshots/${name}`).join('\n')}`,
    );
  }

  return sections.join('\n\n');
}