import { join } from 'node:path';
import {
  FindingSeverity,
  StepReportStatus,
  StepRunStatus,
} from '@issue-resolver/shared';
import type {
  ChangeClass,
  SessionEvent,
  StepReport,
} from '@issue-resolver/shared';
import { capSessionEvents } from '../../pi/session-events-cap';
import { reportArtifactsPresent } from '../report-archive';
import { rebuildReportPage } from '../report-page';
import { REPORT_MD_FILE } from '../report-render';
import { readTextFileOrNull } from '../../util/files';
import { briefSummary } from '../iteration-report-engine';
import {
  detectModelLeak,
  recordObservedModel,
  recordReportWarnings,
} from '../report-warnings';
import { persistStepRunResult } from '../step-run-persist';
import { recordManagerOutcome, unmarkManagerRunActive } from './tracking';
import type {
  ManagerRunContext,
  ManagerRunDeps,
  ManagerRunState,
  RunManagerAgentInput,
} from './types';
import { messageOf } from '../../util/errors';

export interface SettledManagerRun {
  status: StepRunStatus;
  failure: unknown;
}

function feedbackFor(
  status: StepRunStatus,
  failure: unknown,
  hasHtml: boolean,
  rendered: { warnings: string[] },
  truncated: boolean,
): string | null {
  if (status === StepRunStatus.failed) {
    const reason = messageOf(failure);
    return `manager failed: ${reason}`;
  }
  if (hasHtml) return null;
  if (truncated) {
    return 'report.html не собран движком: прогон оборван лимитом вывода модели (maxTokens) — ход закончился на размышлении';
  }
  return `страница не собрана: ${rendered.warnings.join('; ') || 'report.md пуст'}`;
}

function managerSummary(hostDir: string, fallback: string): string {
  const md = readTextFileOrNull(join(hostDir, REPORT_MD_FILE));
  const section = md?.match(/##\s*Итог[^\n]*\n+([\s\S]*?)(?:\n##\s|$)/i);
  return briefSummary(section?.[1]?.trim() || fallback);
}

function stepReportFor(state: ManagerRunState, hostDir: string): StepReport {
  const doc = state.doc;
  const summary =
    managerSummary(hostDir, doc?.summary ?? '') ||
    (state.status === StepRunStatus.success
      ? 'Краткий итог — в report.md.'
      : messageOf(state.failure));
  return {
    status:
      doc?.verdict ??
      (state.status === StepRunStatus.success
        ? StepReportStatus.pass
        : StepReportStatus.fail),
    summary,
    ...(doc?.changeClass
      ? { changeClass: doc.changeClass as ChangeClass }
      : {}),
    findings: (doc?.findings ?? []).filter(
      (finding) =>
        finding.severity === FindingSeverity.critical ||
        finding.severity === FindingSeverity.major,
    ),
  };
}

export async function settleManagerRun(
  deps: ManagerRunDeps,
  input: RunManagerAgentInput,
  ctx: ManagerRunContext,
): Promise<SettledManagerRun> {
  const { session, stepRunId, state } = ctx;
  unmarkManagerRunActive(input.issueId);
  session.stop();
  recordObservedModel(input.issueId, state.observedModel);

  const rebuilt = await rebuildReportPage(input.issueId, input.hostDir);
  const rendered = { html: rebuilt.ok, warnings: rebuilt.warnings };
  if (rebuilt.warnings.some((warning) => warning.startsWith('скриншоты'))) {
    console.warn('report screenshots failed', {
      issueId: input.issueId,
      summary: rebuilt.embed,
    });
  }

  const artifacts = reportArtifactsPresent(input.hostDir);
  if (state.status === StepRunStatus.success && !artifacts.md) {
    state.status = StepRunStatus.failed;
    state.failure = 'report.md отсутствует после прогона';
  }

  if (state.status === StepRunStatus.success) {
    const warnings = [
      ...detectModelLeak(input.hostDir, state.observedModel ?? input.model),
      ...rendered.warnings,
      ...(state.anchorPath
        ? [`anchored on previous report: ${state.anchorPath}`]
        : []),
    ];
    if (warnings.length > 0) {
      recordReportWarnings(input.issueId, warnings);
      console.warn('model id leaked into report artifacts', {
        issueId: input.issueId,
        warnings,
      });
    } else {
      recordReportWarnings(input.issueId, null);
    }
    recordManagerOutcome(input.issueId, false);
  } else {
    recordManagerOutcome(input.issueId, true);
  }

  const snapshot = session.snapshot();
  const truncated = snapshot.events.some(
    (event: SessionEvent) =>
      event.type === 'notice' && event.message.includes('лимитом вывода'),
  );
  await persistStepRunResult(deps.db, stepRunId, {
    label: 'manager',
    status: state.status,
    feedback: feedbackFor(
      state.status,
      state.failure,
      artifacts.html,
      rendered,
      truncated,
    ),
    stdout: snapshot.stdout,
    stderr: snapshot.stderr,
    events: capSessionEvents(snapshot.events),
    stats: snapshot.stats,
    report: stepReportFor(state, input.hostDir),
  });

  return { status: state.status, failure: state.failure };
}