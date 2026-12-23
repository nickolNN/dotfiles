import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PipelineStep } from '@issue-resolver/shared';
import type {
  ChildAgentName,
  ChildModels,
  ChildThinkingLevels,
  ModelDescriptor,
} from '@issue-resolver/shared';
import { readPromptAsync } from '../workflow/prompts/loader';

export interface ChildAgent {
  name: string;
  description: string;
  tools?: string;
  excludeTools?: string;
  model?: string;
  thinkingLevel?: string;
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
  'memory_*',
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
  excludeTools: 'memory_*',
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
  [PipelineStep.manager]: [VIEWER, RECON],
  [PipelineStep.devops]: [VIEWER, WORKER],
};

export const CHILD_AGENT_PREFIX = 'ir-';
export const CHILD_ROSTER_DIR_NAME = '.child-roster';

export const childAgentId = (name: string): string =>
  `${CHILD_AGENT_PREFIX}${name}`;

export const childRosterDirFor = (workspaceRoot: string): string =>
  join(workspaceRoot, CHILD_ROSTER_DIR_NAME);

export function stepChildAgents(step: PipelineStep): ChildAgent[] {
  return [...STEP_CHILDREN[step]];
}

export function stepChildAllow(step: PipelineStep): string {
  return stepChildAgents(step)
    .map((agent) => childAgentId(agent.name))
    .join(',');
}

const ALL_CHILDREN: readonly ChildAgent[] = [
  ...new Map(
    Object.values(STEP_CHILDREN)
      .flat()
      .map((agent) => [agent.name, agent]),
  ).values(),
];

const BROWSER_TOOLS = ['bash', 'agent-browser'];

export function childDrivesBrowser(agent: ChildAgent): boolean {
  const excluded = (agent.excludeTools ?? '').split(',');
  if (BROWSER_TOOLS.some((tool) => excluded.includes(tool))) return false;
  if (agent.tools === undefined) return true;
  if (agent.tools.includes('+') || agent.tools.includes('-')) return true;
  return agent.tools
    .split(',')
    .some((tool) => BROWSER_TOOLS.includes(tool.trim()));
}

const REVIEW_AXIS_CHILDREN = new Set(['standards', 'spec']);

async function renderChild(agent: ChildAgent): Promise<string> {
  const body = await readPromptAsync(`child-${agent.name}.md`);
  const rules = await readPromptAsync('child-return-rules.md');
  const axis = REVIEW_AXIS_CHILDREN.has(agent.name)
    ? `\n\n${await readPromptAsync('child-review-axis.md')}`
    : '';
  const driving = childDrivesBrowser(agent)
    ? `\n\n${await readPromptAsync('browser-driving.md')}`
    : '';
  const lines = [
    `name: ${childAgentId(agent.name)}`,
    `description: ${JSON.stringify(agent.description)}`,
  ];
  if (agent.tools !== undefined) lines.push(`tools: ${JSON.stringify(agent.tools)}`);
  if (agent.excludeTools !== undefined) {
    lines.push(`excludeTools: ${JSON.stringify(agent.excludeTools)}`);
  }
  if (agent.model !== undefined) {
    lines.push(`model: ${JSON.stringify(agent.model)}`);
  }
  if (agent.thinkingLevel !== undefined) {
    lines.push(`thinking: ${JSON.stringify(agent.thinkingLevel)}`);
  }
  return `---\n${lines.join('\n')}\n---\n\n${body}${axis}${driving}\n\n${rules}\n`;
}

async function writeIfChanged(path: string, body: string): Promise<void> {
  const current = await readFile(path, 'utf-8').catch(() => null);
  if (current === body) return;
  await writeFile(path, body, 'utf-8');
}

function inCatalog(catalog: ModelDescriptor[], id: string): boolean {
  return catalog.some((m) => `${m.provider}/${m.id}` === id);
}

function resolveChildConfig(
  agent: ChildAgent,
  childModels: ChildModels,
  childThinkingLevels: ChildThinkingLevels,
  catalog: ModelDescriptor[],
): ChildAgent {
  const name = agent.name as ChildAgentName;
  const configured = childModels[name];
  const model =
    configured && inCatalog(catalog, configured) ? configured : undefined;
  const thinkingLevel = model ? childThinkingLevels[name] : undefined;
  return { ...agent, model, thinkingLevel };
}

export async function writeChildRoster(
  workspaceRoot: string,
  childModels: ChildModels = {},
  childThinkingLevels: ChildThinkingLevels = {},
  catalog: ModelDescriptor[] = [],
): Promise<string> {
  const dir = childRosterDirFor(workspaceRoot);
  await mkdir(dir, { recursive: true });
  const wanted = new Set(ALL_CHILDREN.map((agent) => `${childAgentId(agent.name)}.md`));
  for (const entry of await readdir(dir)) {
    if (entry.endsWith('.md') && !wanted.has(entry)) {
      await rm(join(dir, entry), { force: true });
    }
  }
  for (const agent of ALL_CHILDREN) {
    const resolved = resolveChildConfig(
      agent,
      childModels,
      childThinkingLevels,
      catalog,
    );
    await writeIfChanged(
      join(dir, `${childAgentId(agent.name)}.md`),
      await renderChild(resolved),
    );
  }
  return dir;
}