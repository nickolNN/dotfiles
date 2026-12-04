import { WorkspaceProgressStep } from '@issue-resolver/shared';
import type { WorkspaceProgressReporter } from '@issue-resolver/shared';
import {
  PipelineStep,
  SessionAddress,
  WorkspaceProgressStatus,
  extractRepoNameFromUrl,
} from '@issue-resolver/shared';
import { workspaceContainerDirFor } from '../../workspace/paths';
import type { BootstrapGate, RepoWorkspaces } from './bootstrap';
import type { PrepareContext } from './types';

export async function prepareRunInstructions(
  ctx: PrepareContext,
  prepared: RepoWorkspaces,
  isBootstrapEnabled: BootstrapGate,
  onProgress?: WorkspaceProgressReporter,
): Promise<string[]> {
  const { deps, issueId, workspaceHostDir, spec } = ctx;
  const generatedRows: string[] = [];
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
          message: 'пропущен',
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