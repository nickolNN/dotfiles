export { formatDuration as formatStepDuration } from '../../lib/time';
export { stepDurationMs } from '../../lib/time';
import {
  ExecutionMode,
  PipelineStep,
  StepRunStatus,
  WorkspaceProgressStatus,
  parseStepReport,
} from '@issue-resolver/shared';
import type {
  IssueFile,
  ModelDescriptor,
  PiLiveEvent,
  PiSessionFileEntry,
  SavedRepo,
  SessionModelInfo,
  StepRunWithLog,
} from '@issue-resolver/shared';
import { isRecord } from '../../api/guards';
import type { RepoRowData } from '../../components/RepoRow';
import type { BranchReloadReport } from '../../components/issue-form/useIssueRepositories';
import {
  RepositoriesEditCode,
  UpdateIssueRepositoriesError,
  type IssueRepositoriesInput,
} from '../../api/client';
import { messageOf } from '../../lib/errors';
import {
  CODE_HINTS,
  CYCLE_MODEL_ID,
  FILE_CHANGING_TOOLS,
  HARNESS_RESULT_FILE,
  MALFORMED_BODY_HINT,
  STEP_RUN_STATUSES,
  WORKSPACE_STEP_LABELS,
} from './constants';

export function isMultiAgentIteration(runs: StepRunWithLog[]): boolean {
  const latestRefine = runs
    .filter((run) => run.step === PipelineStep.refine)
    .sort((a, b) => b.attempt - a.attempt)[0];
  const mode = parseStepReport(latestRefine?.report ?? '')?.execution?.mode;
  return mode === ExecutionMode.stages;
}

export function workspaceStepLabel(step: string, repo?: string): string {
  const label = WORKSPACE_STEP_LABELS[step] ?? step;
  return repo ? `${label} ${repo}` : label;
}

export function workspaceStepMark(status: WorkspaceProgressStatus): string {
  switch (status) {
    case WorkspaceProgressStatus.running:
      return '⏳';
    case WorkspaceProgressStatus.done:
      return '✓';
    case WorkspaceProgressStatus.warning:
      return '!';
    case WorkspaceProgressStatus.error:
      return '✕';
  }
}

export function isStepRunStatus(
  value: string | undefined,
): value is StepRunStatus {
  return value !== undefined && STEP_RUN_STATUSES.has(value);
}

export function stepRunMark(status: StepRunStatus): string {
  switch (status) {
    case StepRunStatus.pending:
      return 'pending';
    case StepRunStatus.running:
      return 'active';
    case StepRunStatus.success:
      return '✓';
    case StepRunStatus.failed:
      return '✕';
    case StepRunStatus.aborted:
      return 'aborted';
    case StepRunStatus.needs_input:
      return '!';
    case StepRunStatus.skipped:
      return '—';
  }
}

function toolPathOf(args: unknown): string | null {
  if (!isRecord(args)) return null;
  const { path } = args;
  return typeof path === 'string' && path.length > 0 ? path : null;
}

export function stepChangedFiles(
  events: readonly PiLiveEvent[],
  entries?: readonly PiSessionFileEntry[],
): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  const consider = (toolName: string, args: unknown): void => {
    if (!FILE_CHANGING_TOOLS.has(toolName)) return;
    const path = toolPathOf(args);
    if (path === null || path.endsWith(HARNESS_RESULT_FILE)) return;
    if (seen.has(path)) return;
    seen.add(path);
    files.push(path);
  };
  for (const entry of entries ?? []) {
    if (!isRecord(entry) || entry.type !== 'message' || !isRecord(entry.message)) {
      continue;
    }
    const message = entry.message;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'toolCall' && typeof block.name === 'string') {
        consider(block.name, block.arguments);
      }
    }
  }
  for (const event of events) {
    if (
      isRecord(event) &&
      event.type === 'tool_execution_start' &&
      typeof event.toolName === 'string'
    ) {
      consider(event.toolName, event.args);
    }
  }
  return files;
}

export function filterArtifacts(files: IssueFile[]): IssueFile[] {
  return files.filter((file) => {
    const path = file.rel_path;
    if (
      path.startsWith('node_modules/') ||
      path.startsWith('.git/') ||
      path.startsWith('.yarn/') ||
      path.startsWith('.cache/')
    ) {
      return false;
    }
    const name = file.name;
    if (
      name === 'package-lock.json' ||
      name === 'yarn.lock' ||
      name === 'bun.lockb' ||
      name === 'pnpm-lock.yaml' ||
      name.endsWith('.log')
    ) {
      return false;
    }
    return true;
  });
}

export function controlModelList(models: SessionModelInfo[]): ModelDescriptor[] {
  return [
    ...models.map((model) => ({
      id: model.id,
      provider: model.provider,
      ...(model.name ? { name: model.name } : {}),
    })),
    { id: CYCLE_MODEL_ID, name: '↻ следующая' },
  ];
}

export function savedRepoIdOf(url: string, savedRepos: SavedRepo[]): string {
  const target = url.trim();
  const match = savedRepos.find(
    (repo) => repo.url === target || repo.cloneUrl === target,
  );
  return match?.id ?? '';
}

export function filledRows(rows: RepoRowData[]): RepoRowData[] {
  return rows.filter(
    (row) => row.repo_id.length > 0 || (row.repository_url ?? '').length > 0,
  );
}

export function rowLabel(row: RepoRowData, savedRepos: SavedRepo[]): string {
  const saved = savedRepos.find((repo) => repo.id === row.repo_id);
  return saved?.fullName ?? saved?.url ?? row.repository_url ?? row.repo_id;
}

export function validateRows(
  rows: RepoRowData[],
  savedRepos: SavedRepo[],
): string | null {
  const seen = new Set<string>();
  for (const row of filledRows(rows)) {
    const key = row.repo_id.length > 0 ? row.repo_id : row.repository_url;
    if (key !== undefined && seen.has(key)) {
      return `${rowLabel(row, savedRepos)} добавлен дважды — оставь одну строку.`;
    }
    seen.add(key ?? '');
  }
  return null;
}

export function toInput(row: RepoRowData): IssueRepositoriesInput {
  const input: IssueRepositoriesInput = {
    bootstrap_enabled: row.bootstrap_enabled,
    dev_server: row.dev_server === true,
    create_mr: row.create_mr === true,
  };
  if (row.id) input.id = row.id;
  if (row.base_branch.length > 0) input.base_branch = row.base_branch;
  if (row.repo_id.length > 0) {
    input.repo_id = row.repo_id;
  } else if (row.repository_url) {
    input.repository_url = row.repository_url;
  }
  return input;
}

export function saveErrorMessage(error: unknown): string {
  const base = messageOf(error, 'Не удалось сохранить репозитории');
  if (error instanceof UpdateIssueRepositoriesError && error.code !== null) {
    return `${CODE_HINTS[error.code]} ${base}`;
  }
  return base;
}

export function saveMalformedHint(field: string): string {
  return `${MALFORMED_BODY_HINT} «${field}» — данные задачи будут перечитаны.`;
}

export function isUnknownBranch(error: unknown): boolean {
  return (
    error instanceof UpdateIssueRepositoriesError &&
    error.code === RepositoriesEditCode.unknown_branch
  );
}

export function branchReloadHint(report: BranchReloadReport): string {
  if (report.attempted === 0) {
    return 'Перечитывать нечего: ни одна строка не выбрана из реестра.';
  }
  if (report.loaded === 0) {
    return 'Перечитать ветки не удалось: git недоступен.';
  }
  if (report.loaded < report.attempted) {
    return (
      `Перечитано ${report.loaded} из ${report.attempted}; ` +
      `не удалось: ${report.failedNames.join(', ')}.`
    );
  }
  return (
    `Перечитано ${report.loaded} из ${report.attempted}; ` +
    'отклонённая ветка осталась в списке — выбери другую.'
  );
}

export function devServerNoneHint(port: number | null, pid: number | null): string {
  if (port === null) {
    return 'Dev-сервер не выбран ни для одного репозитория — сервер задачи не запускается.';
  }
  if (pid === null) {
    return `Dev-сервер не выбран: порт ${port} зарезервирован, но dev-сервер не отвечает.`;
  }
  return `Dev-сервер не выбран: сервер на порту ${port} будет остановлен, порт освободится.`;
}
