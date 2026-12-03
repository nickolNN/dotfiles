import { eq } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  WorkspaceProgressStatus,
  WorkspaceProgressStep,
  extractRepoNameFromUrl,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { nowIso } from '../db/rows';
import { issues } from '../db/schema';
import { listIssueRepositories } from '../repositories/issue-repositories.repo';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../workspace/paths';
import { allocateDevPort, releaseIssueDevPorts, reserveDevPort } from '../port-allocator';
import {
  DEV_SERVER_SCRIPT,
  readOwnedDevServerPid,
  startRepoDevServer,
  stopDevServerProcess,
} from './dev-server';
import type { IterationRunDeps, RunIssueIterationInput } from './service-contracts';

function liveDevServerPids(
  workspaceDir: string,
  repoNames: string[],
  storedPid: number | null,
): Array<{ pid: number; ownedDir: string }> {
  const found = new Map<number, string>();
  if (storedPid !== null) found.set(storedPid, workspaceDir);
  for (const repoName of repoNames) {
    const pid = readOwnedDevServerPid(workspaceDir, repoName);
    if (pid !== null && !found.has(pid)) {
      found.set(pid, join(workspaceDir, repoName));
    }
  }
  return [...found].map(([pid, ownedDir]) => ({ pid, ownedDir }));
}

export async function restartDevServerForIteration(
  db: Db,
  deps: IterationRunDeps,
  input: RunIssueIterationInput,
): Promise<void> {
  const issueId = input.issue.id;
  const issueRow = db
    .select()
    .from(issues)
    .where(eq(issues.id, issueId))
    .get();
  const storedPid = issueRow?.dev_server_pid ?? null;
  const storedPort = issueRow?.dev_server_port ?? null;
  const workspaceDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    issueId,
  );
  const repositories = listIssueRepositories(db, issueId);
  const repoNames = repositories.map((repository) =>
    extractRepoNameFromUrl(repository.repository_url),
  );
  const entry = repositories.find((repository) => repository.dev_server);
  const entryName =
    entry === undefined ? null : extractRepoNameFromUrl(entry.repository_url);
  const runningPids = liveDevServerPids(workspaceDir, repoNames, storedPid);

  for (const running of runningPids) {
    await stopDevServerProcess(running.pid, running.ownedDir);
  }

  if (runningPids.length > 0) {
    releaseIssueDevPorts(issueId);
    db.update(issues)
      .set({ dev_server_port: null, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();
  }

  if (entryName === null) return;

  const port =
    storedPort !== null && (await reserveDevPort(issueId, storedPort))
      ? storedPort
      : await allocateDevPort(issueId);
  const pid = startRepoDevServer(workspaceDir, entryName, port, issueId);

  if (pid === null) {
    releaseIssueDevPorts(issueId);
    db.update(issues)
      .set({ dev_server_port: null, dev_server_pid: null })
      .where(eq(issues.id, issueId))
      .run();
    const missingScript = !existsSync(
      join(workspaceDir, entryName, DEV_SERVER_SCRIPT),
    );
    deps.sse.publish({
      type: 'workspace_progress',
      issueId,
      data: JSON.stringify({
        step: WorkspaceProgressStep.dev_server,
        repo: entryName,
        status: WorkspaceProgressStatus.warning,
        message: missingScript
          ? `${DEV_SERVER_SCRIPT} не найден`
          : 'не удалось запустить dev-сервер',
      }),
      ts: nowIso(),
    });
    return;
  }

  db.update(issues)
    .set({ dev_server_port: port, dev_server_pid: pid })
    .where(eq(issues.id, issueId))
    .run();
}
