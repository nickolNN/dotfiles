import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PipelineStep,
  StepReportStatus,
  StepRunStatus,
  TaskStatus,
  parseStepReport,
} from '@issue-resolver/shared';
import type {
  StepReport,
  StepReportFinding,
  StepRunWithLog,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { nowIso } from '../db/rows';
import {
  createStepRun,
  listStepRunsByIssue,
  listStepRunsWithLog,
} from '../repositories/step-runs.repo';
import { archiveReportArtifacts } from './report-archive';
import { rebuildReportPage } from './report-page';
import {
  REPORT_JSON_FILE,
  REPORT_MD_FILE,
  SHOT_EXTENSIONS,
} from './report-render';
import { recordReportOutcome } from './report-run/tracking';
import { refreshLatestResultSnapshot } from './result-snapshot';
import { persistStepRunResult } from './step-run-persist';
import { readTextFileOrNull } from '../util/files';
import { JSON_PARSE_FAILED, tryParseJson } from '../util/json-file';
import { asRecord } from '../util/records';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../workspace/paths';
import type { IterationTerminalOutcome } from './iteration/contracts';
import type { IterationRunDeps } from './service-contracts';

export interface EngineMrLink {
  repository_url: string;
  url: string;
  title: string;
}

export interface EngineReportStep {
  step: string;
  status: string;
  summary: string;
  changeClass?: string;
  findings?: StepReportFinding[];
}

export interface EngineReportDoc {
  verdict: 'pass' | 'fail';
  title: string;
  generatedAt: string;
  status: string;
  summary: string;
  changeClass: string | null;
  steps: EngineReportStep[];
  merge_requests: EngineMrLink[];
  findings: StepReportFinding[];
  screenshots: string[];
}

export interface EngineReportInput {
  title: string;
  number: number;
  status: string;
  runs: StepRunWithLog[];
  mergeRequests: EngineMrLink[];
  screenshots: string[];
  generatedAt: string;
}

const VERDICT_TEXT: Record<EngineReportDoc['verdict'], string> = {
  pass: '✅ Выполнено',
  fail: '❌ Не выполнено',
};

const KEY_SEVERITIES = new Set<string>(['critical', 'major']);

function verdictOf(status: string): EngineReportDoc['verdict'] {
  return status === TaskStatus.completed ? 'pass' : 'fail';
}

function briefSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  const sentences = trimmed
    .split(/(?<=[.!?])\s+/)
    .slice(0, 2)
    .join(' ')
    .trim();
  if (sentences.length <= 300) return sentences;
  const cut = sentences.slice(0, 300);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 200 ? lastSpace : 300).trimEnd()}…`;
}

function findingText(finding: StepReportFinding): string {
  return (
    finding.description || finding.title || finding.detail || finding.severity
  );
}

export function buildEngineReport(input: EngineReportInput): {
  md: string;
  doc: EngineReportDoc;
} {
  const { title, number, status, runs, mergeRequests, screenshots, generatedAt } =
    input;
  const verdict = verdictOf(status);
  const steps: EngineReportStep[] = [];
  const findings: StepReportFinding[] = [];
  let changeClass: string | null = null;
  let resolveSummary = '';
  let prSummary = '';

  for (const run of runs) {
    const report: StepReport | null = run.report
      ? parseStepReport(run.report)
      : null;
    if (report === null) continue;
    const step: EngineReportStep = {
      step: run.step,
      status: run.status,
      summary: report.summary,
    };
    if (report.changeClass) {
      step.changeClass = report.changeClass;
      if (run.step === PipelineStep.resolve) changeClass = report.changeClass;
    }
    if (report.findings && report.findings.length > 0) {
      step.findings = report.findings;
      findings.push(...report.findings);
    }
    steps.push(step);
    if (run.step === PipelineStep.resolve) resolveSummary = report.summary;
    if (run.step === PipelineStep.pr) prSummary = report.summary;
  }

  const fullSummary = resolveSummary || prSummary;
  const summary =
    briefSummary(fullSummary) ||
    (verdict === StepReportStatus.pass
      ? 'Изменений не потребовалось.'
      : 'Итерация завершилась без итогового описания.');
  const keyFindings = findings.filter((finding) =>
    KEY_SEVERITIES.has(finding.severity),
  );

  const lines: string[] = [
    `# ${title}`,
    '',
    `${VERDICT_TEXT[verdict]} — итерация #${number}.`,
    '',
    '## Итог',
    '',
    summary,
  ];
  if (changeClass !== null) {
    lines.push('', `Класс изменения: ${changeClass}.`);
  }
  if (mergeRequests.length > 0) {
    lines.push('', '## Ссылки', '');
    for (const mr of mergeRequests) {
      lines.push(`- [${mr.title || mr.url}](${mr.url})`);
    }
  }
  if (keyFindings.length > 0) {
    lines.push('', '## Замечания', '');
    for (const finding of keyFindings.slice(0, 5)) {
      lines.push(`- **${finding.severity}**: ${findingText(finding)}`);
    }
  }
  if (screenshots.length > 0) {
    lines.push('', '## Скриншоты', '');
    for (const name of screenshots) {
      lines.push(`![${name}](screenshots/${name})`);
    }
  }

  const doc: EngineReportDoc = {
    verdict,
    title,
    generatedAt,
    status,
    summary: fullSummary || summary,
    changeClass,
    steps,
    merge_requests: mergeRequests,
    findings,
    screenshots,
  };

  return { md: `${lines.join('\n')}\n`, doc };
}

function readMergeRequests(hostDir: string): EngineMrLink[] {
  const parsed = tryParseJson(readTextFileOrNull(join(hostDir, 'result.json')));
  if (parsed === JSON_PARSE_FAILED) return [];
  const list = asRecord(parsed)?.merge_requests;
  if (!Array.isArray(list)) return [];
  const links: EngineMrLink[] = [];
  for (const item of list) {
    const mr = asRecord(item);
    const url = typeof mr?.url === 'string' ? mr.url.trim() : '';
    if (url === '') continue;
    links.push({
      repository_url:
        typeof mr?.repository_url === 'string' ? mr.repository_url : '',
      url,
      title: typeof mr?.title === 'string' ? mr.title : '',
    });
  }
  return links;
}

function referencedScreenshots(
  runs: StepRunWithLog[],
  hostDir: string,
): string[] {
  const dir = join(hostDir, 'screenshots');
  const found = new Set<string>();
  for (const run of runs) {
    if (!run.report) continue;
    const refs =
      run.report.match(/[A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]+/g) ?? [];
    for (const ref of refs) {
      const rel = ref.replace(/^screenshots\//, '');
      if (SHOT_EXTENSIONS.test(rel) && existsSync(join(dir, rel))) {
        found.add(rel);
      }
    }
  }
  return [...found];
}

export async function emitIterationReport(
  db: Db,
  deps: IterationRunDeps,
  outcome: IterationTerminalOutcome,
): Promise<void> {
  try {
    const hostDir = workspaceHostDirFor(
      deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
      outcome.issueId,
    );
    const runs = await listStepRunsWithLog(db, outcome.iterationId);
    const { md, doc } = buildEngineReport({
      title: outcome.issueTitle,
      number: outcome.iterationNumber,
      status: outcome.iterationStatus,
      runs,
      mergeRequests: readMergeRequests(hostDir),
      screenshots: referencedScreenshots(runs, hostDir),
      generatedAt: nowIso(),
    });

    archiveReportArtifacts(deps.workspaceRoot, outcome.issueId);
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(join(hostDir, REPORT_MD_FILE), md, 'utf8');
    writeFileSync(
      join(hostDir, REPORT_JSON_FILE),
      `${JSON.stringify(doc, null, 2)}\n`,
      'utf8',
    );

    const previous = await listStepRunsByIssue(db, outcome.issueId);
    const attempt =
      previous.filter((run) => run.step === PipelineStep.report).length + 1;
    const row = await createStepRun(db, {
      issueId: outcome.issueId,
      iterationId: null,
      step: PipelineStep.report,
      attempt,
      context: 'post-iteration',
    });

    const rendered = await rebuildReportPage(outcome.issueId, hostDir);
    await persistStepRunResult(db, row.id, {
      label: 'report',
      status: StepRunStatus.success,
      feedback: null,
      report: { artifacts: { md: true, html: rendered.ok } },
      stdout: '',
      stderr: '',
      events: [],
      stats: null,
    });
    recordReportOutcome(outcome.issueId, false);
    await refreshLatestResultSnapshot(db, deps.workspaceRoot, outcome.issueId);
  } catch (error) {
    console.error('engine iteration report failed', {
      issueId: outcome.issueId,
      error,
    });
  }
}