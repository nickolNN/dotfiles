import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import {
  IssueRunKind,
  SessionAddress,
  StepRunStatus,
  extractRepoNameFromUrl,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { issues } from '../db/schema';
import type { StepSessionRegistry } from '../pi/session-registry';
import type { SseHub } from '../sse/hub';
import { allocateDevPort, isDevPortFree, releaseIssueDevPorts } from '../port-allocator';
import { listClaimedDevPorts } from '../repositories/dev-ports.repo';
import {
  DEFAULT_WORKSPACE_ROOT,
  containerNameFor,
  workspaceContainerDirFor,
  workspaceHostDirFor,
} from '../workspace/paths';
import { dbRunInstructionsStore } from './db-adapters';
import {
  collectDevOpsContext,
  devServerEntryRepoName,
  finishDevopsSession,
  isDevopsRunActive,
  startDevopsSession,
  type DevOpsRunRepos,
} from './devops-session';
import { RUN_INSTRUCTIONS_FILE } from './devops';
import {
  DEV_SERVER_LOG_FILE,
  DEV_SERVER_PID_FILE,
  DEV_SERVER_SCRIPT,
  clearDevServerPid,
  devServerResponds,
  isProcessAlive,
  pidServesDir,
  readDevServerLogTail,
  readOwnedDevServerPid,
  startRepoDevServer,
} from './dev-server';
import type { DevOpsFactory } from './prepare-workspace';
import type { DevopsModelSettings } from './run-deps';
import { skipIfActive } from '../util/active-runs';
import { messageOf } from '../util/errors';

export interface DevopsRunDeps extends DevopsModelSettings {
  db: Db;
  sse: SseHub;
  devopsFactory: DevOpsFactory;
  control?: StepSessionRegistry;
  workspaceRoot?: string;
  local?: boolean;
  devServerStartupMs?: number;
}

const DEV_SERVER_STARTUP_MS = 60_000;

async function storedPortUsableByIssue(
  deps: DevopsRunDeps,
  issueId: string,
  hostDir: string,
  port: number,
): Promise<boolean> {
  if (await isDevPortFree(port)) return true;
  const pid =
    deps.db
      .select({ pid: issues.dev_server_pid })
      .from(issues)
      .where(eq(issues.id, issueId))
      .get()?.pid ?? null;
  if (pid === null || !isProcessAlive(pid)) return false;
  return pidServesDir(pid, hostDir) !== false;
}

export interface RunDevopsAgentInput {
  issueId: string;
  repositories: DevOpsRunRepos[];
  trigger?: string;
}

function clearDevOpsArtifacts(hostDir: string, repoName: string): void {
  const repoDir = join(hostDir, repoName);
  rmSync(join(repoDir, RUN_INSTRUCTIONS_FILE), { force: true });
  rmSync(join(repoDir, DEV_SERVER_SCRIPT), { force: true });
  rmSync(join(repoDir, DEV_SERVER_PID_FILE), { force: true });
  rmSync(join(repoDir, DEV_SERVER_LOG_FILE), { force: true });
}

type RepoOutcome = { repo: string; ok: boolean; error?: string };

async function ensureEntryDevServer(
  deps: DevopsRunDeps,
  issueId: string,
  hostDir: string,
  devPort: number,
  entryName: string | null,
  targets: DevOpsRunRepos[],
  results: RepoOutcome[],
): Promise<string | null> {
  if (entryName === null) {
    return 'dev-сервер не запущен: у задачи нет репозитория-точки входа';
  }
  if (
    !targets.some(
      (repo) => extractRepoNameFromUrl(repo.repository_url) === entryName,
    )
  ) {
    if (devPort > 0 && (await devServerResponds(devPort, 5, 600))) return null;
    return `dev-сервер не запущен: ${entryName} не участвовала в этом прогоне`;
  }

  const scriptPath = join(hostDir, entryName, DEV_SERVER_SCRIPT);
  const entryResult = results.find((item) => item.repo === entryName) ?? null;
  let pid = readOwnedDevServerPid(hostDir, entryName);
  let serving = pid !== null && (await devServerResponds(devPort, 5, 600));

  if (!serving && entryResult?.ok === true && existsSync(scriptPath)) {
    const started = startRepoDevServer(hostDir, entryName, devPort, issueId);
    const attempts = Math.max(
      1,
      Math.ceil((deps.devServerStartupMs ?? DEV_SERVER_STARTUP_MS) / 1000),
    );
    serving =
      started !== null && (await devServerResponds(devPort, attempts, 1000));
    pid = serving ? started : null;
  }

  if (serving && pid !== null) {
    deps.db
      .update(issues)
      .set({ dev_server_port: devPort, dev_server_pid: pid })
      .where(eq(issues.id, issueId))
      .run();
    return null;
  }
  if (entryResult !== null && entryResult.ok && existsSync(scriptPath)) {
    const logTail = readDevServerLogTail(hostDir, entryName);
    entryResult.ok = false;
    entryResult.error = `dev server не отвечает на :${devPort}${
      logTail ? ` (${logTail})` : ''
    }`;
    clearDevServerPid(hostDir, entryName);
    return null;
  }
  if (!existsSync(scriptPath)) {
    return `dev-сервер не запущен: нет ${entryName}/DEV_SERVER.sh`;
  }
  return null;
}

export async function runDevopsAgent(
  deps: DevopsRunDeps,
  input: RunDevopsAgentInput,
): Promise<void> {
  const sessionId = SessionAddress.forIssueRun(
    input.issueId,
    IssueRunKind.devops,
  ).toString();

  if (
    skipIfActive(isDevopsRunActive, IssueRunKind.devops, input.issueId, input.trigger)
  ) {
    return;
  }

  const hostDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    input.issueId,
  );
  const containerDir = deps.local
    ? hostDir
    : workspaceContainerDirFor(input.issueId);
  const runStore = dbRunInstructionsStore(deps.db);
  const storedPort =
    deps.db
      .select({ port: issues.dev_server_port })
      .from(issues)
      .where(eq(issues.id, input.issueId))
      .get()?.port ?? undefined;
  let devPort = storedPort;
  let portAllocatedNow = false;

  const handle = await startDevopsSession(deps.db, deps, {
    issueId: input.issueId,
    sessionId,
    context: input.trigger ?? 'manual',
    enabled: true,
  });
  if (!handle) return;

  const startedAt = Date.now();
  console.log(
    `devops agent started: issue=${input.issueId} trigger=${input.trigger ?? 'manual'} at=${new Date(startedAt).toISOString()}`,
  );

  try {
    const targets = input.repositories.filter(
      (repo) => repo.bootstrap_enabled !== false,
    );
    if (targets.length === 0) {
      await finishDevopsSession(deps.db, deps, handle, {
        issueId: input.issueId,
        status: StepRunStatus.failed,
        summary: 'нет репозиториев с включённым bootstrap',
        feedback: 'все репозитории исключены из сборки',
      });
      return;
    }

    const missing = targets.filter(
      (repo) =>
        !existsSync(
          join(hostDir, extractRepoNameFromUrl(repo.repository_url), '.git'),
        ),
    );
    if (missing.length > 0) {
      const names = missing
        .map((repo) => extractRepoNameFromUrl(repo.repository_url))
        .join(', ');
      await finishDevopsSession(deps.db, deps, handle, {
        issueId: input.issueId,
        status: StepRunStatus.failed,
        summary: 'рабочая папка не подготовлена',
        feedback: `клон отсутствует: ${names}`,
      });
      return;
    }

    const context = collectDevOpsContext(deps.db, input.issueId, targets);
    if (
      devPort !== undefined &&
      !(await storedPortUsableByIssue(deps, input.issueId, hostDir, devPort))
    ) {
      console.error(
        `devops: порт ${devPort} занимает чужой процесс, выделяю новый (issue=${input.issueId})`,
      );
      devPort = undefined;
      releaseIssueDevPorts(input.issueId);
      deps.db
        .update(issues)
        .set({ dev_server_port: null, dev_server_pid: null })
        .where(eq(issues.id, input.issueId))
        .run();
    }
    if (devPort === undefined) {
      devPort = await allocateDevPort(
        input.issueId,
        listClaimedDevPorts(deps.db, input.issueId),
      );
      portAllocatedNow = true;
      deps.db
        .update(issues)
        .set({ dev_server_port: devPort, dev_server_pid: null })
        .where(eq(issues.id, input.issueId))
        .run();
    }
    const results: RepoOutcome[] = [];

    for (const repo of targets) {
      const repoName = extractRepoNameFromUrl(repo.repository_url);
      const agent = deps.devopsFactory({
        containerName: containerNameFor(input.issueId),
        hostWorkspaceDir: hostDir,
        containerWorkspaceDir: containerDir,
        issueId: input.issueId,
        stepRunId: sessionId,
        registry: deps.control,
        tagInstructions: context.tagInstructions,
        cachedInstructions: runStore.getInstructions(repo.id),
        credentials: runStore.getCredentials?.(repo.repository_url) ?? null,
        reposNames: context.reposNames,
        reposRequireDevServer: context.reposRequireDevServer,
        reposInstructions: context.reposInstructions,
        model: deps.devopsModel,
        thinkingLevel: deps.devopsThinkingLevel,
        timeoutMs: deps.devopsTimeoutMs,
        onStdout: (chunk) => handle.session.callbacks.onStdout(chunk),
        onStderr: (chunk) => handle.session.callbacks.onStderr(chunk),
        onEvent: (event) => handle.session.callbacks.onEvent(event),
      });

      clearDevOpsArtifacts(hostDir, repoName);

      const result = await agent.runDevOps(
        containerDir,
        repo.repository_url,
        repoName,
        devPort,
      );
      if (result.stats) handle.session.setStats(result.stats);

      if (result.success && result.instructions) {
        runStore.saveGenerated(repo.id, result.instructions);
        results.push({ repo: repoName, ok: true });
      } else {
        runStore.saveFailed(repo.id);
        results.push({
          repo: repoName,
          ok: false,
          error: result.error ?? 'не удалось собрать инструкции',
        });
      }
    }

    const entryNote = await ensureEntryDevServer(
      deps,
      input.issueId,
      hostDir,
      devPort,
      devServerEntryRepoName(deps.db, input.issueId),
      targets,
      results,
    );

    const failed = results.filter((item) => !item.ok);
    const ok = results.length - failed.length;
    const status: StepRunStatus =
      failed.length === 0 ? StepRunStatus.success : StepRunStatus.failed;
    if (portAllocatedNow && ok === 0) {
      deps.db
        .update(issues)
        .set({ dev_server_port: null, dev_server_pid: null })
        .where(and(eq(issues.id, input.issueId), isNull(issues.dev_server_pid)))
        .run();
      releaseIssueDevPorts(input.issueId);
    }
    await finishDevopsSession(deps.db, deps, handle, {
      issueId: input.issueId,
      status,
      summary:
        entryNote === null
          ? `DevOps: ${ok}/${results.length} репозиториев`
          : `DevOps: ${ok}/${results.length} репозиториев; ${entryNote}`,
      feedback:
        failed.length > 0
          ? failed.map((item) => `${item.repo}: ${item.error}`).join('; ')
          : entryNote,
    });
    console.log(
      `devops agent finished: issue=${input.issueId} status=${status} durationMs=${Date.now() - startedAt}`,
    );
  } catch (error) {
    const message = messageOf(error);
    if (portAllocatedNow) {
      deps.db
        .update(issues)
        .set({ dev_server_port: null, dev_server_pid: null })
        .where(and(eq(issues.id, input.issueId), isNull(issues.dev_server_pid)))
        .run();
      releaseIssueDevPorts(input.issueId);
    }
    await finishDevopsSession(deps.db, deps, handle, {
      issueId: input.issueId,
      status: StepRunStatus.failed,
      summary: `DevOps прерван: ${message}`,
      feedback: message,
    });
    console.error('devops agent failed', {
      issueId: input.issueId,
      durationMs: Date.now() - startedAt,
      error,
    });
  }
}
