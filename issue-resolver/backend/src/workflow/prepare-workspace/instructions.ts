import { WorkspaceProgressStep } from '@issue-resolver/shared';
import type { WorkspaceProgressReporter } from '@issue-resolver/shared';
import {
  PipelineStep,
  RunInstructionsStatus,
  SessionAddress,
  WorkspaceProgressStatus,
  extractRepoNameFromUrl,
} from '@issue-resolver/shared';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { RUN_INSTRUCTIONS_FILE } from '../devops';
import { workspaceContainerDirFor } from '../../workspace/paths';
import type { BootstrapGate, RepoWorkspaces } from './bootstrap';
import type { PrepareContext, RunInstructionsPort } from './types';

const SKIPPED_PROGRESS_MESSAGE = 'пропущен';

function instructionsAreCached(
  runInstructions: RunInstructionsPort,
  issueRepositoryId: string,
  workspacePath: string,
): boolean {
  return (
    runInstructions.getStatus(issueRepositoryId) ===
      RunInstructionsStatus.generated &&
    existsSync(join(workspacePath, RUN_INSTRUCTIONS_FILE))
  );
}

export async function prepareRunInstructions(
  ctx: PrepareContext,
  prepared: RepoWorkspaces,
  isBootstrapEnabled: BootstrapGate,
  onProgress?: WorkspaceProgressReporter,
): Promise<string[]> {
  const { deps, issueId, workspaceHostDir, spec } = ctx;
  const generatedRows: string[] = [];
  let devopsSlotBusy = false;
  const runInstructions = deps.runInstructions;
  onProgress?.({
    step: WorkspaceProgressStep.checking_instructions,
    status: WorkspaceProgressStatus.running,
  });
  if (deps.devops && runInstructions) {
    const containerWorkspaceDir = deps.local
      ? workspaceHostDir
      : workspaceContainerDirFor(issueId);
    for (const workspace of prepared) {
      const repoName = extractRepoNameFromUrl(workspace.repoUrl);
      const issueRepositoryId = ctx.issueRepositoryIdFor(workspace);
      if (issueRepositoryId === null) {
        console.warn(
          `run instructions not cached: no issue repository row for ${repoName}`,
        );
      }
      if (!isBootstrapEnabled(workspace)) {
        onProgress?.({
          step: PipelineStep.devops,
          repo: repoName,
          status: WorkspaceProgressStatus.done,
          message: SKIPPED_PROGRESS_MESSAGE,
        });
        continue;
      }
      if (
        issueRepositoryId !== null &&
        instructionsAreCached(
          runInstructions,
          issueRepositoryId,
          workspace.path,
        )
      ) {
        generatedRows.push(issueRepositoryId);
        onProgress?.({
          step: WorkspaceProgressStep.checking_instructions,
          repo: repoName,
          status: WorkspaceProgressStatus.done,
        });
        continue;
      }
      if (!devopsSlotBusy && (await deps.openDevopsSession?.()) === false) {
        devopsSlotBusy = true;
      }
      if (devopsSlotBusy) {
        onProgress?.({
          step: PipelineStep.devops,
          repo: repoName,
          status: WorkspaceProgressStatus.warning,
          message: SKIPPED_PROGRESS_MESSAGE,
        });
        continue;
      }
      onProgress?.({
        step: WorkspaceProgressStep.checking_instructions,
        repo: repoName,
        status: WorkspaceProgressStatus.running,
      });
      onProgress?.({
        step: PipelineStep.devops,
        repo: repoName,
        status: WorkspaceProgressStatus.running,
      });
      const devopsId = SessionAddress.forIssueRun(issueId, PipelineStep.devops).toString();
      const devops = deps.devops({
        containerName: spec.containerName,
        hostWorkspaceDir: workspaceHostDir,
        containerWorkspaceDir,
        issueId,
        iterationId: deps.iterationId,
        stepRunId: devopsId,
        registry: deps.control,
        tagInstructions: deps.tagInstructions,
        cachedInstructions:
          issueRepositoryId === null
            ? null
            : runInstructions.getInstructions(issueRepositoryId),
        credentials: runInstructions.getCredentials?.(workspace.repoUrl) ?? null,
        reposNames: deps.reposNames,
        reposRequireDevServer: deps.reposRequireDevServer,
        reposInstructions: deps.reposInstructions,
        model: deps.devopsModel,
        thinkingLevel: deps.devopsThinkingLevel,
        timeoutMs: deps.devopsTimeoutMs,
        onStdout: (chunk) => deps.onDevOpsStdout?.(repoName, chunk),
        onStderr: (chunk) => deps.onDevOpsStderr?.(repoName, chunk),
        onEvent: (event) => deps.onDevOpsEvent?.(repoName, event),
      });
      const result = await devops.runDevOps(
        containerWorkspaceDir,
        workspace.repoUrl,
        repoName,
        deps.devServerPort,
        relative(workspaceHostDir, workspace.path),
      );
      if (result.success && result.instructions) {
        if (issueRepositoryId !== null) {
          runInstructions.saveGenerated(issueRepositoryId, result.instructions);
          generatedRows.push(issueRepositoryId);
        }
        console.log(
          `run instructions for ${repoName}:\n${result.instructions}`,
        );
        onProgress?.({
          step: PipelineStep.devops,
          repo: repoName,
          status: WorkspaceProgressStatus.done,
          message: 'Инструкции сохранены',
        });
      } else {
        if (issueRepositoryId !== null) {
          runInstructions.saveFailed(issueRepositoryId);
        }
        onProgress?.({
          step: PipelineStep.devops,
          repo: repoName,
          status: WorkspaceProgressStatus.error,
          message: result.error ?? 'не удалось сгенерировать инструкции',
        });
      }
    }
  }
  onProgress?.({
    step: WorkspaceProgressStep.checking_instructions,
    status: WorkspaceProgressStatus.done,
  });
  return generatedRows;
}