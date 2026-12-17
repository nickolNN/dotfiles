import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import {
  PipelineStep,
  StepReportStatus,
  TaskStatus,
  isBlockingFinding,
  parseStepReport,
} from '@issue-resolver/shared';
import type {
  ChangeClass,
  StepReport,
  StepReportFinding,
  StepRunWithLog,
  StepRunStatus,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { SHOT_EXTENSIONS } from './report-render';
import { spawnManagerAgent } from './manager-spawn';
import { readTextFileOrNull } from '../util/files';
import { JSON_PARSE_FAILED, tryParseJson } from '../util/json-file';
import { asRecord } from '../util/records';
import type { IterationTerminalOutcome } from './iteration/contracts';
import type { IterationRunDeps } from './service-contracts';

export interface EngineMrLink {
  repository_url: string;
  url: string;
  title: string;
}

export interface EngineReportStep {
  step: PipelineStep;
  status: StepRunStatus;
  summary: string;
  changeClass?: ChangeClass;
  findings?: StepReportFinding[];
}

export interface EngineReportDoc {
  verdict: 'pass' | 'fail';
  title: string;
  generatedAt: string;
  status: string;
  summary: string;
  changeClass: ChangeClass | null;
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

export const VERDICT_TEXT: Record<EngineReportDoc['verdict'], string> = {
  [StepReportStatus.pass]: '✅ Выполнено',
  [StepReportStatus.fail]: '❌ Не выполнено',
};

function verdictOf(status: string): EngineReportDoc['verdict'] {
  return status === TaskStatus.completed
    ? StepReportStatus.pass
    : StepReportStatus.fail;
}

export function briefSummary(text: string): string {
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
  let changeClass: ChangeClass | null = null;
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
  const keyFindings = findings.filter(isBlockingFinding);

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

export function readMergeRequestsChecked(hostDir: string): {
  links: EngineMrLink[];
  malformed: boolean;
} {
  const text = readTextFileOrNull(join(hostDir, 'result.json'));
  if (text === null) return { links: [], malformed: false };
  const parsed = tryParseJson(text);
  if (parsed === JSON_PARSE_FAILED) return { links: [], malformed: true };
  const list = asRecord(parsed)?.merge_requests;
  if (list == null) return { links: [], malformed: false };
  if (!Array.isArray(list)) return { links: [], malformed: true };
  const links: EngineMrLink[] = [];
  let malformed = false;
  for (const item of list) {
    const mr = asRecord(item);
    const url = typeof mr?.url === 'string' ? mr.url.trim() : '';
    if (url === '') {
      malformed = true;
      continue;
    }
    links.push({
      repository_url:
        typeof mr?.repository_url === 'string' ? mr.repository_url : '',
      url,
      title: typeof mr?.title === 'string' ? mr.title : '',
    });
  }
  return { links, malformed };
}

function shotWithinDir(dir: string, rel: string): boolean {
  if (isAbsolute(rel) || rel.split('/').includes('..')) return false;
  const base = resolve(dir);
  return resolve(base, rel).startsWith(base + sep);
}

export function referencedScreenshots(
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
      if (!shotWithinDir(dir, rel)) continue;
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
    await spawnManagerAgent(db, deps, outcome);
  } catch (error) {
    console.error('engine iteration report failed', {
      issueId: outcome.issueId,
      error,
    });
  }
}