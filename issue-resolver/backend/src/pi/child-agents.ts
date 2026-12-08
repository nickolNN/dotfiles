import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PipelineStep } from '@issue-resolver/shared';
import { readPromptAsync } from '../workflow/prompts/loader';

export interface ChildAgent {
  name: string;
  description: string;
  tools?: string;
  excludeTools?: string;
}

export const READ_ONLY_CHILD_EXCLUDES = [
  'bash',
  'powershell',
  'write',
  'edit',
  'ast_grep_replace',
  'agent-browser',
  'mcp__chrome_devtools__*',
  'pi_lens_activate_tools',
  'memory_write',
  'memory_forget',
  'memory_restore',
  'scratchpad',
].join(',');

const VIEWER: ChildAgent = {
  name: 'viewer',
  description: 'Reads one image and returns text facts about it. Use instead of reading an image yourself.',
  tools: 'read',
};

const RECON: ChildAgent = {
  name: 'recon',
  description: 'Read-only investigation of a repository. Returns compressed findings with file:line evidence.',
  tools: '+grep,+find,+ls',
  excludeTools: READ_ONLY_CHILD_EXCLUDES,
};

const WORKER: ChildAgent = {
  name: 'worker',
  description: 'General-purpose implementation child with the full toolset. Give it a disjoint file set.',
};

const STANDARDS: ChildAgent = {
  name: 'standards',
  description: 'Review axis one: does the change follow the repository standards and avoid the smell baseline.',
  tools: '+grep,+find,+ls',
  excludeTools: READ_ONLY_CHILD_EXCLUDES,
};

const SPEC: ChildAgent = {
  name: 'spec',
  description: 'Review axis two: does the change do what the task and plan asked, no more and no less.',
  tools: '+grep,+find,+ls',
  excludeTools: READ_ONLY_CHILD_EXCLUDES,
};

const STEP_CHILDREN: Record<PipelineStep, readonly ChildAgent[]> = {
  [PipelineStep.refine]: [VIEWER, RECON],
  [PipelineStep.resolve]: [VIEWER, WORKER],
  [PipelineStep.review]: [VIEWER, STANDARDS, SPEC],
  [PipelineStep.test]: [VIEWER, WORKER],
  [PipelineStep.pr]: [VIEWER, RECON],
  [PipelineStep.report]: [VIEWER, RECON],
  [PipelineStep.devops]: [VIEWER, WORKER],
};

export function stepChildAgents(step: PipelineStep): ChildAgent[] {
  return [...STEP_CHILDREN[step]];
}

async function renderChild(agent: ChildAgent): Promise<string> {
  const body = await readPromptAsync(`child-${agent.name}.md`);
  const rules = await readPromptAsync('child-return-rules.md');
  const lines = [`name: ${agent.name}`, `description: ${agent.description}`];
  if (agent.tools !== undefined) lines.push(`tools: ${agent.tools}`);
  if (agent.excludeTools !== undefined) lines.push(`excludeTools: ${agent.excludeTools}`);
  return `---\n${lines.join('\n')}\n---\n\n${body}\n\n${rules}\n`;
}

async function writeIfChanged(path: string, body: string): Promise<void> {
  const current = await readFile(path, 'utf-8').catch(() => null);
  if (current === body) return;
  await writeFile(path, body, 'utf-8');
}

export async function writeChildAgents(
  workingDir: string,
  step: PipelineStep,
): Promise<string> {
  const dir = join(workingDir, '.pi', 'agents');
  await mkdir(dir, { recursive: true });
  const agents = stepChildAgents(step);
  const wanted = new Set(agents.map((agent) => `${agent.name}.md`));
  for (const entry of await readdir(dir)) {
    if (entry.endsWith('.md') && !wanted.has(entry)) {
      await rm(join(dir, entry), { force: true });
    }
  }
  for (const agent of agents) {
    await writeIfChanged(join(dir, `${agent.name}.md`), await renderChild(agent));
  }
  return dir;
}

async function foreignChildren(
  workingDir: string,
  step: PipelineStep,
): Promise<string[]> {
  const wanted = new Set(stepChildAgents(step).map((agent) => `${agent.name}.md`));
  try {
    const entries = await readdir(join(workingDir, '.pi', 'agents'));
    return entries.filter((entry) => entry.endsWith('.md') && !wanted.has(entry));
  } catch {
    return [];
  }
}

export async function prepareChildAgents(
  workingDir: string,
  step: PipelineStep,
): Promise<void> {
  try {
    await writeChildAgents(workingDir, step);
  } catch (error) {
    const stale = await foreignChildren(workingDir, step);
    if (stale.length > 0) {
      throw new Error(
        `step child roster cannot be rewritten, stale children remain: ${stale.join(', ')}`,
      );
    }
    console.error('failed to write step child agents', error);
  }
}
