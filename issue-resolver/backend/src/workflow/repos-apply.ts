import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
  SyntheticDevopsContext,
  IssueRunKind,
  PipelineStep,
  SessionAddress,
  StepRunStatus,
  WorkspaceProgressStatus,
  WorkspaceProgressStep,
  extractRepoNameFromUrl,
} from '@issue-resolver/shared';
import type { WorkspaceProgress } from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { issues } from '../db/schema';
import { nowIso } from '../db/rows';
import { releaseIssueDevPorts } from '../port-allocator';
import type { GitService } from '../git/service';
import { repoName } from '../git/paths';
import type { DevopsSettings } from './run-deps';
import type { SseHub } from '../sse/hub';
import type { StepSessionRegistry } from '../pi/session-registry';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../workspace/paths';
import {
  DEV_SERVER_LOG_FILE,
  DEV_SERVER_PID_FILE,
  DEV_SERVER_SCRIPT,
  readOwnedDevServerPid,
  stopDevServerProcess,
} from './dev-server';
import { RUN_INSTRUCTIONS_FILE } from './devops';
import { runDevopsAgent } from './devops-run';
import {
  createStepRun,
  listStepRunsByIssue,
  updateStepRun,
} from '../repositories/step-runs.repo';
import { listIssueRepositories } from '../repositories/issue-repositories.repo';
import { stepStatusEvent } from './sse-events';
import { messageOf } from '../util/errors';

export const REPOS_EDITED_TRIGGER = SyntheticDevopsContext.repos_edited;

export interface RepositoryRow {
  id: string;
  repository_url: string;
  base_branch: string;
  bootstrap_enabled: boolean;
  dev_server: boolean;
}

export interface ApplyRepositoriesInput {
  issueId: string;
  before: RepositoryRow[];
}

export interface ReposApplyDeps extends DevopsSettings {
  git: GitService;
  sse: SseHub;
  control?: StepSessionRegistry;
  workspaceRoot?: string;
  local?: boolean;
}

export interface ReposDelta {
  empty: boolean;
  clone: RepositoryRow[];
  install: RepositoryRow[];
  devops: RepositoryRow[];
  artifactsOnly: RepositoryRow[];
  entryBefore: string | null;
  entryAfter: string | null;
  entryChanged: boolean;
  stopDevServer: boolean;
  stoppedUrls: string[];
}

const REPO_ARTIFACTS = [
  RUN_INSTRUCTIONS_FILE,
  DEV_SERVER_SCRIPT,
  DEV_SERVER_PID_FILE,
  DEV_SERVER_LOG_FILE,
];

export function repositoriesDelta(
  before: RepositoryRow[],
  after: RepositoryRow[],
): ReposDelta {
  const urlOf = (row: RepositoryRow): string => row.repository_url;
  const beforeUrls = new Set(before.map(urlOf));
  const afterUrls = new Set(after.map(urlOf));
  const beforeByUrl = new Map(before.map((row) => [urlOf(row), row]));
  const afterByUrl = new Map(after.map((row) => [urlOf(row), row]));

  const added = after.filter((row) => !beforeUrls.has(urlOf(row)));
  const removed = before.filter((row) => !afterUrls.has(urlOf(row)));
  const branchChanged = after.filter((row) => {
    const previous = beforeByUrl.get(urlOf(row));
    return previous !== undefined && previous.base_branch !== row.base_branch;
  });
  const bootstrapEnabled = after.filter((row) => {
    const previous = beforeByUrl.get(urlOf(row));
    return (
      previous !== undefined && !previous.bootstrap_enabled && row.bootstrap_enabled
    );
  });
  const bootstrapDisabled = before.filter((row) => {
    const next = afterByUrl.get(urlOf(row));
    return next !== undefined && row.bootstrap_enabled && !next.bootstrap_enabled;
  });

  const previousEntry = before.find((row) => row.dev_server);
  const entryBefore = previousEntry?.repository_url ?? null;
  const entryAfter = after.find((row) => row.dev_server)?.repository_url ?? null;
  const entryRow = entryAfter === null ? undefined : afterByUrl.get(entryAfter);
  const entryChanged = entryBefore !== entryAfter;

  const devops = dedupeRows([
    ...added,
    ...branchChanged,
    ...bootstrapEnabled,
    ...(entryChanged && entryRow !== undefined ? [entryRow] : []),
  ]).filter((row) => row.bootstrap_enabled);

  const install = dedupeRows([...added, ...bootstrapEnabled]).filter(
    (row) => row.bootstrap_enabled,
  );

  const changed =
    added.length +
    removed.length +
    branchChanged.length +
    bootstrapEnabled.length +
    bootstrapDisabled.length +
    (entryChanged ? 1 : 0);

  return {
    empty: changed === 0,
    clone: added,
    install,
    devops,
    artifactsOnly: dedupeRows([...removed, ...bootstrapDisabled]),
    entryBefore,
    entryAfter,
    entryChanged,
    stopDevServer: entryChanged || devops.some((r) => r.repository_url === entryAfter),
    stoppedUrls: dedupeRows([
      ...(previousEntry === undefined ? [] : [previousEntry]),
      ...removed,
    ]).map(urlOf),
  };
}

export async function applyRepositories(
  db: Db,
  deps: ReposApplyDeps,
  input: ApplyRepositoriesInput,
): Promise<void> {
  const hostDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    input.issueId,
  );
  const stored = listIssueRepositories(db, input.issueId);
  const delta = repositoriesDelta(input.before, stored);
  const repair = delta.empty ? missingCheckouts(hostDir, stored) : [];
  if (delta.empty && repair.length === 0) return;
  const cloneRows = dedupeRows([...delta.clone, ...repair]);

  const sessionId = SessionAddress.forIssueRun(
    input.issueId,
    IssueRunKind.devops,
  ).toString();
  const previousRuns = await listStepRunsByIssue(db, input.issueId);
  const marker = await createStepRun(db, {
    issueId: input.issueId,
    iterationId: null,
    step: PipelineStep.devops,
    attempt:
      previousRuns.filter((run) => run.step === PipelineStep.devops).length + 1,
    context: REPOS_EDITED_TRIGGER,
  });
  const progress = createProgressReporter(deps.sse, input.issueId, () => {
    void updateStepRun(db, marker.id, {}).catch(() => undefined);
  });
  const failApply = async (message: string): Promise<void> => {
    await updateStepRun(db, marker.id, {
      status: StepRunStatus.failed,
      feedback: message,
    });
    await closeSiblingRuns(db, input.issueId, marker.id, message);
    deps.sse.publish(
      stepStatusEvent(input.issueId, sessionId, StepRunStatus.failed, {
        step: PipelineStep.devops,
      }),
    );
    console.error(`repos apply failed: issue=${input.issueId} ${message}`);
  };

  if (delta.stopDevServer) {
    const stopped = await stopIssueDevServers(
      db,
      hostDir,
      input.issueId,
      delta.stoppedUrls,
    );
    if (delta.entryAfter === null) {
      releaseIssueDevPorts(input.issueId);
      db.update(issues)
        .set({ dev_server_port: null, dev_server_pid: null })
        .where(eq(issues.id, input.issueId))
        .run();
    } else if (stopped) {
      db.update(issues)
        .set({ dev_server_pid: null })
        .where(eq(issues.id, input.issueId))
        .run();
    }
  }

  for (const row of delta.artifactsOnly) {
    clearRepoArtifacts(hostDir, extractRepoNameFromUrl(row.repository_url));
  }

  if (cloneRows.length > 0) {
    try {
      await deps.git.prepare({
        repoUrls: cloneRows.map((row) => row.repository_url),
        baseBranches: cloneRows.map((row) => row.base_branch),
        workspacePath: hostDir,
        onRepoProgress: (repoUrl, status) =>
          progress({
            step: WorkspaceProgressStep.cloning,
            repo: extractRepoNameFromUrl(repoUrl),
            status,
          }),
      });
    } catch (error) {
      const message = messageOf(error);
      for (const row of cloneRows) {
        progress({
          step: WorkspaceProgressStep.cloning,
          repo: extractRepoNameFromUrl(row.repository_url),
          status: WorkspaceProgressStatus.error,
          message,
        });
      }
      await failApply(message);
      return;
    }
  }

  if (delta.install.length > 0) {
    const paths = delta.install.map(
      (row) => `${hostDir}/${extractRepoNameFromUrl(row.repository_url)}`,
    );
    try {
      await deps.git.installDependencies(paths);
    } catch (error) {
      const message = messageOf(error);
      for (const row of delta.install) {
        progress({
          step: WorkspaceProgressStep.installing,
          repo: extractRepoNameFromUrl(row.repository_url),
          status: WorkspaceProgressStatus.error,
          message,
        });
      }
      await failApply(message);
      return;
    }
    for (const row of delta.install) {
      progress({
        step: WorkspaceProgressStep.installing,
        repo: extractRepoNameFromUrl(row.repository_url),
        status: WorkspaceProgressStatus.done,
      });
    }
  }

  const devopsFactory = deps.devopsFactory;
  if (delta.devops.length > 0) {
    if (!devopsFactory) {
      const message = 'devops factory не настроен — репозитории применены без него';
      for (const row of delta.devops) {
        progress({
          step: WorkspaceProgressStep.devops,
          repo: extractRepoNameFromUrl(row.repository_url),
          status: WorkspaceProgressStatus.warning,
          message,
        });
      }
      await failApply(message);
      return;
    }

    try {
      await runDevopsAgent(
        { ...deps, db, devopsFactory },
        {
          issueId: input.issueId,
          repositories: delta.devops.map((row) => ({
            id: row.id,
            repository_url: row.repository_url,
            bootstrap_enabled: row.bootstrap_enabled,
          })),
          trigger: REPOS_EDITED_TRIGGER,
        },
      );
    } catch (error) {
      await failApply(messageOf(error));
      return;
    }
  }

  await updateStepRun(db, marker.id, {
    status: StepRunStatus.success,
    feedback: null,
  });
  progress({
    step: WorkspaceProgressStep.ready,
    status: WorkspaceProgressStatus.done,
  });
}

function createProgressReporter(
  sse: SseHub,
  issueId: string,
  touch: () => void,
): (progress: WorkspaceProgress) => void {
  return (progress) => {
    touch();
    sse.publish({
      type: 'workspace_progress',
      issueId,
      data: JSON.stringify(progress),
      ts: nowIso(),
    });
  };
}

function missingCheckouts(
  hostDir: string,
  rows: RepositoryRow[],
): RepositoryRow[] {
  return rows.filter(
    (row) => !existsSync(join(hostDir, repoName(row.repository_url), '.git')),
  );
}

function clearRepoArtifacts(hostDir: string, repoDirName: string): void {
  for (const artifact of REPO_ARTIFACTS) {
    try {
      rmSync(join(hostDir, repoDirName, artifact), { force: true });
    } catch (error) {
      console.error('failed to clear repository artifact', {
        repoDirName,
        artifact,
        error,
      });
    }
  }
}

async function stopIssueDevServers(
  db: Db,
  hostDir: string,
  issueId: string,
  repoUrls: string[],
): Promise<boolean> {
  const storedPid =
    db
      .select({ pid: issues.dev_server_pid })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get()?.pid ?? null;
  const pids = new Set<number>();
  if (storedPid !== null) pids.add(storedPid);
  for (const repoUrl of repoUrls) {
    const pid = readOwnedDevServerPid(hostDir, extractRepoNameFromUrl(repoUrl));
    if (pid !== null) pids.add(pid);
  }

  for (const pid of pids) {
    await stopDevServerProcess(pid, hostDir);
  }
  return pids.size > 0;
}

async function closeSiblingRuns(
  db: Db,
  issueId: string,
  markerId: string,
  message: string,
): Promise<void> {
  const runs = await listStepRunsByIssue(db, issueId);
  for (const run of runs) {
    if (run.id === markerId || run.context !== REPOS_EDITED_TRIGGER) continue;
    if (
      run.status !== StepRunStatus.pending &&
      run.status !== StepRunStatus.running
    ) {
      continue;
    }
    await updateStepRun(db, run.id, {
      status: StepRunStatus.failed,
      feedback: message,
    });
  }
}

function dedupeRows(rows: RepositoryRow[]): RepositoryRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.repository_url)) return false;
    seen.add(row.repository_url);
    return true;
  });
}
