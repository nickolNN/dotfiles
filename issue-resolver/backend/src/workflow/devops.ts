import { readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PipelineStep } from '@issue-resolver/shared';
import type { SessionEvent, SessionStats, ThinkingLevel } from '@issue-resolver/shared';
import { childRosterDirFor, stepChildAllow } from '../pi/child-agents';
import type { PiRunner } from '../pi/runner';
import { PORT_RANGE_LABEL } from '../port-allocator';
import { issueSessionDir, sessionDisplayName } from '../pi/session-paths';
import { stepExcludeTools, stepSkills } from '../pi/tool-policy';
import { DEVOPS_SYSTEM_APPEND, withSharedFragments } from './prompts';
import { skillRouting } from './prompts/skill-routing';
import { messageOf } from '../util/errors';
import { renderPlaceholders } from '../prompt-render';
import { stripPromptHeader } from '../workflow/prompts/loader';
import { readTextFileOrNullAsync } from '../util/files';

export const DEFAULT_DEVOPS_PROMPT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..',
  'prompts',
  'devops.md',
);

export const RUN_INSTRUCTIONS_FILE = 'RUN_INSTRUCTIONS.md';

export interface DevOpsResult {
  success: boolean;
  instructions: string | null;
  error?: string;
  stats?: SessionStats | null;
}

export interface DevOpsAgent {
  runDevOps(
    workspaceDir: string,
    repoUrl: string,
    repoName: string,
    devServerPort: number | undefined,
    repoPath: string,
  ): Promise<DevOpsResult>;
}

export interface PiDevOpsAgentOptions {
  pi: PiRunner;
  containerName: string;
  hostWorkspaceDir: string;
  issueId?: string;
  iterationId?: string;
  stepRunId?: string;
  registry?: import('../pi/session-registry').StepSessionRegistry;
  tagInstructions?: string | null;
  cachedInstructions?: string | null;
  credentials?: string | null;
  reposNames?: string | null;
  reposRequireDevServer?: string | null;
  reposInstructions?: string | null;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  timeoutMs?: number;
  promptPath?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onEvent?: (event: SessionEvent) => void;
}

export function renderDevOpsPrompt(
  template: string,
  repoDir: string,
  repoName: string,
  devServerPort: number,
  tagInstructions?: string | null,
  reposNames?: string | null,
  reposRequireDevServer?: string | null,
  reposInstructions?: string | null,
  cachedInstructions?: string | null,
  credentials?: string | null,
): string {
  const buildReposInstructions = (
    raw: string | null | undefined,
  ): string => {
    if (!raw?.trim()) return '';
    return `\n## Repository Instructions (per-repo)\n\n${raw.trim()}\n`;
  };

  return renderPlaceholders(template, {
    REPO_DIR: repoDir,
    REPO_NAME: repoName,
    DEV_SERVER_PORT: String(devServerPort),
    DEV_PORT_RANGE: PORT_RANGE_LABEL,
    TAG_INSTRUCTIONS: tagInstructions?.trim()
      ? `\n## Tag Instructions (workspace-level)\n\n${tagInstructions.trim()}\n`
      : '',
    REPOS_NAMES: reposNames?.trim() || '(none)',
    REPOS_REQUIRE_DEV_SERVER: reposRequireDevServer?.trim() || '(none)',
    REPOS_INSTRUCTIONS: buildReposInstructions(reposInstructions),
    CACHED_INSTRUCTIONS: cachedInstructions?.trim()
      ? cachedInstructions.trim()
      : 'None: this repository has no saved instructions yet.',
    CREDENTIALS: credentials?.trim()
      ? [
          '```',
          credentials.trim(),
          '```',
        ].join('\n')
      : 'None supplied. Record in `## Auth` whether the app can be verified without a login.',
  });
}

export function loadDevOpsPrompt(
  repoDir: string,
  repoName: string,
  devServerPort: number,
  promptPath: string = DEFAULT_DEVOPS_PROMPT_PATH,
  tagInstructions?: string | null,
  reposNames?: string | null,
  reposRequireDevServer?: string | null,
  reposInstructions?: string | null,
  cachedInstructions?: string | null,
  credentials?: string | null,
): string {
  const template = stripPromptHeader(readFileSync(promptPath, 'utf-8'));
  const body = renderDevOpsPrompt(
    template,
    repoDir,
    repoName,
    devServerPort,
    tagInstructions,
    reposNames,
    reposRequireDevServer,
    reposInstructions,
    cachedInstructions,
    credentials,
  );
  const routing = skillRouting(PipelineStep.devops);
  return withSharedFragments(
    routing ? `${body}\n\n${routing}` : body,
    PipelineStep.devops,
    ['browser-driving-brief.md'],
  );
}


async function readRunInstructions(path: string): Promise<string | null> {
  return (await readTextFileOrNullAsync(path))?.trim() ?? null;
}

export class PiDevOpsAgent implements DevOpsAgent {
  constructor(private readonly options: PiDevOpsAgentOptions) {}

  async runDevOps(
    workspaceDir: string,
    _repoUrl: string,
    repoName: string,
    devServerPort: number | undefined,
    repoPath: string,
  ): Promise<DevOpsResult> {
    if (devServerPort === undefined) {
      return {
        success: false,
        instructions: null,
        error: 'задаче не выделен entry-порт dev-сервера',
        stats: null,
      };
    }
    const checkoutPath = repoPath;
    const repoDir = posix.join(workspaceDir, checkoutPath);
    const hostInstructionsPath = join(
      this.options.hostWorkspaceDir,
      checkoutPath,
      RUN_INSTRUCTIONS_FILE,
    );

    let stderr = '';
    try {
      const prompt = loadDevOpsPrompt(
        repoDir,
        repoName,
        devServerPort,
        this.options.promptPath,
        this.options.tagInstructions,
        this.options.reposNames,
        this.options.reposRequireDevServer,
        this.options.reposInstructions,
        this.options.cachedInstructions,
        this.options.credentials,
      );
      const result = await this.options.pi.run(
        this.options.containerName,
        prompt,
        {
          cwd: workspaceDir,
          childAllow: stepChildAllow(PipelineStep.devops),
          childRosterDir: childRosterDirFor(dirname(workspaceDir)),
          model: this.options.model,
          thinkingLevel: this.options.thinkingLevel,
          timeoutMs: this.options.timeoutMs,
          issueId: this.options.issueId,
          iterationId: this.options.iterationId,
          stepRunId: this.options.stepRunId,
          registry: this.options.registry,
          excludeTools: stepExcludeTools(),
          skills: stepSkills(PipelineStep.devops),
          systemAppend: DEVOPS_SYSTEM_APPEND,
          ...(this.options.issueId
            ? {
                sessionDir: issueSessionDir(this.options.issueId),
                sessionName: sessionDisplayName({
                  step: PipelineStep.devops,
                  issueId: this.options.issueId,
                }),
              }
            : {}),
          onStdout: this.options.onStdout,
          onStderr: this.options.onStderr,
          onEvent: this.options.onEvent,
        },
      );
      stderr = result.stderr.trim();

      const instructions = await readRunInstructions(hostInstructionsPath);
      if (instructions !== null) {
        return { success: true, instructions, stats: result.stats ?? null };
      }
      return {
        success: false,
        instructions: null,
        stats: result.stats ?? null,
        error:
          stderr ||
          (result.exitCode !== 0
            ? `devops exited with code ${result.exitCode}`
            : `${RUN_INSTRUCTIONS_FILE} not found or empty`),
      };
    } catch (error) {
      return {
        success: false,
        instructions: null,
        error: messageOf(error),
      };
    }
  }
}