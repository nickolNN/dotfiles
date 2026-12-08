import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { eq } from 'drizzle-orm';
import type { SessionEvent, WorkspaceProgress } from '@issue-resolver/shared';
import {
  IssueRunKind,
  PipelineStep,
  RunInstructionsStatus,
  SessionAddress,
  StepRunStatus,
  TaskStatus,
  WorkspaceProgressStatus,
  WorkspaceProgressStep,
  extractRepoNameFromUrl,
} from '@issue-resolver/shared';
import type { ContainerController } from '../docker/controller';
import {
  CheckoutState,
  createCheckoutLookup,
  type WorkingRepository,
} from '../git/checkout';
import type { GitPrepareResult, GitService } from '../git/service';
import type { StepSessionRegistry } from '../pi/session-registry';
import type { SseHub } from '../sse/hub';
import { issues, iterations } from '../db/schema';
import type { Db } from '../db/client';
import { allocateDevPort, releaseIssueDevPorts } from '../port-allocator';
import { listClaimedDevPorts } from '../repositories/dev-ports.repo';
import { updateTagRunInstructions } from '../repositories/tags.repo';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceContainerDirFor,
  workspaceHostDirFor,
} from '../workspace/paths';
import { dbRunInstructionsStore } from './db-adapters';
import {
  claimWorkspacePrepare,
  touchWorkspacePrepare,
} from './prepare-claim';
import { prepareWorkspace } from './prepare-workspace';
import type { DevopsSettings } from './run-deps';
import {
  collectDevOpsContext,
  finishDevopsSession,
  isDevopsRunActive,
  startDevopsSession,
  type DevopsSessionHandle,
} from './devops-session';
import {
  devServerResponds,
  excludeInfraFiles,
  readOwnedDevServerPid,
  startRepoDevServer,
} from './dev-server';
import { installWorkspaceHelpers } from './workspace-helpers';
import {
  countStepRunsForIssueStep,
  createFailedStepRun,
} from '../repositories/step-runs.repo';
import { messageOf } from '../util/errors';
import { skipIfActive } from '../util/active-runs';
import { nowIso } from '../db/rows';

export interface PrepareIssueWorkspaceDeps extends DevopsSettings {
  container: ContainerController;
  git: GitService;
  sse: SseHub;
  local?: boolean;
  workspaceRoot?: string;
  control?: StepSessionRegistry;
}

const DEVOPS_PREPARE_CONTEXT = 'post-prepare';

async function recordDevServerProblem(
  db: Db,
  issueId: string,
  devopsSession: DevopsSessionHandle | null,
  problem: string | null,
): Promise<void> {
  if (problem === null || devopsSession !== null) return;
  const attempt =
    (await countStepRunsForIssueStep(db, issueId, PipelineStep.devops)) + 1;
  await createFailedStepRun(
    db,
    {
      issueId,
      iterationId: null,
      step: PipelineStep.devops,
      attempt,
      context: DEVOPS_PREPARE_CONTEXT,
    },
    problem,
  ).catch((error) =>
    console.error('failed to record the dev server problem', {
      issueId,
      error,
    }),
  );
}

export interface PrepareRepository extends WorkingRepository {
  id: string;
  base_branch: string;
  dev_server?: boolean;
}

export interface PrepareIssueWorkspaceInput {
  issueId: string;
  iterationId: string;
  repositories: PrepareRepository[];
}

export async function prepareIssueWorkspace(
  db: Db,
  deps: PrepareIssueWorkspaceDeps,
  input: PrepareIssueWorkspaceInput,
): Promise<GitPrepareResult['repoWorkspaces']> {
  const releaseClaim = claimWorkspacePrepare(input.issueId);
  try {
    return await prepareWorkspaceRows(db, deps, input);
  } finally {
    releaseClaim();
  }
}

async function prepareWorkspaceRows(
  db: Db,
  deps: PrepareIssueWorkspaceDeps,
  input: PrepareIssueWorkspaceInput,
): Promise<GitPrepareResult['repoWorkspaces']> {
  const repos = input.repositories;
  const workspaceDir = workspaceHostDirFor(
    deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
    input.issueId,
  );
  const lookup = createCheckoutLookup(workspaceDir);
  const checkouts = repos.flatMap((repo) => {
    const checkout = lookup.findCheckoutFor(repo);
    return checkout.state === CheckoutState.ready
      ? [{ repo, dir: checkout.dir }]
      : [];
  });
  const clonesReady = repos.length > 0 && checkouts.length === repos.length;
  const needPrepare = repos.length > 0 && !clonesReady;

  if (!needPrepare) {
    const baseDir = deps.local
      ? workspaceDir
      : workspaceContainerDirFor(input.issueId);
    const workspaces = checkouts.map(({ repo, dir }) => {
      const repoDir = relative(workspaceDir, dir);
      excludeInfraFiles(workspaceDir, repoDir);
      return {
        repoUrl: repo.repository_url,
        path: join(baseDir, repoDir),
        branch: repo.base_branch,
      };
    });
    installWorkspaceHelpers(workspaceDir);
    return workspaces;
  }

  const devRepo = deps.devopsFactory
    ? repos.find((repo) => repo.dev_server === true)
    : undefined;
  const devServerPort = devRepo
    ? await allocateDevPort(input.issueId, listClaimedDevPorts(db, input.issueId))
    : undefined;

  const {
    tagInstructions,
    reposNames,
    reposRequireDevServer,
    reposInstructions,
  } = collectDevOpsContext(db, input.issueId, input.repositories);

  const devopsRunId = SessionAddress.forIssueRun(
    input.issueId,
    IssueRunKind.devops,
  ).toString();
  let devopsSession: DevopsSessionHandle | null = null;
  const openDevopsSession = async (): Promise<boolean> => {
    if (devopsSession !== null) return true;
    if (deps.devopsFactory === undefined) return true;
    if (
      skipIfActive(
        isDevopsRunActive,
        IssueRunKind.devops,
        input.issueId,
        DEVOPS_PREPARE_CONTEXT,
      )
    ) {
      return false;
    }
    devopsSession = await startDevopsSession(db, deps, {
      issueId: input.issueId,
      iterationId: input.iterationId,
      sessionId: devopsRunId,
      context: DEVOPS_PREPARE_CONTEXT,
      enabled: true,
    });
    return devopsSession !== null;
  };

  const prepareDeps = {
    container: deps.container,
    git: deps.git,
    workspaceRoot: deps.workspaceRoot,
    local: deps.local,
    devopsModel: deps.devopsModel,
    devopsThinkingLevel: deps.devopsThinkingLevel,
    devopsTimeoutMs: deps.devopsTimeoutMs,
    devServerPort,
    issueId: input.issueId,
    iterationId: input.iterationId,
    control: deps.control,
    openDevopsSession,
    tagInstructions,
    reposNames: reposNames || null,
    reposRequireDevServer: reposRequireDevServer || null,
    reposInstructions,
    ...(deps.devopsFactory
      ? { devops: deps.devopsFactory }
      : {}),
    runInstructions: dbRunInstructionsStore(db),
    onDevOpsStdout: (_repo: string, chunk: string): void =>
      devopsSession?.session.callbacks.onStdout(chunk),
    onDevOpsStderr: (_repo: string, chunk: string): void =>
      devopsSession?.session.callbacks.onStderr(chunk),
    onDevOpsEvent: (_repo: string, event: SessionEvent): void =>
      devopsSession?.session.callbacks.onEvent(event),
  };

  const publishWorkspaceProgress = (progress: WorkspaceProgress): void => {
    touchWorkspacePrepare(input.issueId);
    deps.sse.publish({
      type: 'workspace_progress',
      issueId: input.issueId,
      data: JSON.stringify(progress),
      ts: nowIso(),
    });
  };

  const prepStart = nowIso();
  let devServerProblem: string | null = null;
  db.update(issues)
    .set({ status: TaskStatus.preparing, updated_at: prepStart })
    .where(eq(issues.id, input.issueId))
    .run();

  try {
    const prepared = await prepareWorkspace(
      prepareDeps,
      { id: input.issueId },
      repos,
      publishWorkspaceProgress,
    );

    prepared.forEach((workspace) =>
      excludeInfraFiles(workspaceDir, relative(workspaceDir, workspace.path)),
    );
    installWorkspaceHelpers(workspaceDir);

    if (devServerPort !== undefined && devRepo) {
      const preparedDevRepo = prepared.find(
        (workspace) => workspace.repoUrl === devRepo.repository_url,
      );
      const devRepoDir =
        preparedDevRepo === undefined
          ? extractRepoNameFromUrl(devRepo.repository_url)
          : relative(workspaceDir, preparedDevRepo.path);
      const adopted = readOwnedDevServerPid(workspaceDir, devRepoDir);
      const pid =
        adopted !== null && (await devServerResponds(devServerPort, 2, 250))
          ? adopted
          : startRepoDevServer(
              workspaceDir,
              devRepoDir,
              devServerPort,
              input.issueId,
            );
      if (pid !== null) {
        db.update(issues)
          .set({ dev_server_port: devServerPort, dev_server_pid: pid })
          .where(eq(issues.id, input.issueId))
          .run();
      } else {
        releaseIssueDevPorts(input.issueId);
        db.update(issues)
          .set({ dev_server_port: null, dev_server_pid: null })
          .where(eq(issues.id, input.issueId))
          .run();
        devServerProblem = `dev server не запущен: нет ${extractRepoNameFromUrl(
          devRepo.repository_url,
        )}/DEV_SERVER.sh`;
        console.error(`prepare: ${devServerProblem} (issue=${input.issueId})`);
        publishWorkspaceProgress({
          step: WorkspaceProgressStep.dev_server,
          status: WorkspaceProgressStatus.error,
          message: devServerProblem,
        });
      }
    }

    const tagId = db
      .select({ tag_id: issues.tag_id })
      .from(issues)
      .where(eq(issues.id, input.issueId))
      .get()?.tag_id;

    if (tagId) {
      const workspaceInstructionsPath = join(workspaceDir, 'WORKSPACE_INSTRUCTIONS.md');
      if (existsSync(workspaceInstructionsPath)) {
        const wsInstructions = readFileSync(workspaceInstructionsPath, 'utf-8');
        if (wsInstructions.trim()) {
          updateTagRunInstructions(db, tagId, {
            instructions: wsInstructions,
            status: RunInstructionsStatus.generated,
          });
        }
      }
    }

    await finishDevopsSession(db, deps, devopsSession, {
      issueId: input.issueId,
      status: StepRunStatus.success,
      summary:
        devServerProblem === null
          ? 'DevOps completed during workspace preparation'
          : `DevOps: инструкции есть, ${devServerProblem}`,
      feedback: devServerProblem,
    });
    await recordDevServerProblem(db, input.issueId, devopsSession, devServerProblem);

    return prepared;
  } catch (error) {
    releaseIssueDevPorts(input.issueId);
    db.update(issues)
      .set({ dev_server_port: null, dev_server_pid: null })
      .where(eq(issues.id, input.issueId))
      .run();
    console.error('workspace preparation failed', error);
    const failedAt = nowIso();
    const message = messageOf(error);
    db.update(iterations)
      .set({ status: TaskStatus.failed, updated_at: failedAt })
      .where(eq(iterations.id, input.iterationId))
      .run();
    db.update(issues)
      .set({ status: TaskStatus.failed, updated_at: failedAt })
      .where(eq(issues.id, input.issueId))
      .run();

    await finishDevopsSession(db, deps, devopsSession, {
      issueId: input.issueId,
      status: StepRunStatus.failed,
      summary: `Workspace preparation failed: ${message}`,
      feedback: message,
    });

    deps.sse.publish({
      type: 'iteration_status',
      issueId: input.issueId,
      iterationId: input.iterationId,
      data: JSON.stringify({
        iterationId: input.iterationId,
        status: TaskStatus.failed,
        needsInput: false,
        error: message,
      }),
      ts: failedAt,
    });
    throw error;
  }
}
