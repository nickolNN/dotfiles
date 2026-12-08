import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PipelineStep } from '@issue-resolver/shared';

export interface ChildAgent {
  name: string;
  description: string;
  tools?: string;
  excludeTools?: string;
  body: string;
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

const CHILD_RETURN_RULES = [
  'Return your result as text to the caller. The caller owns every deliverable file.',
  'Never write `.issue-step-result.json`, a step narrative, a stage outcome, or `plan.md`.',
  'Use absolute paths. You cannot see the caller prompt, so nothing is "above" or "below" you.',
  'Quote `file:line` for every claim you make about code.',
].join('\n');

const VIEWER: ChildAgent = {
  name: 'viewer',
  description: 'Reads one image and returns text facts about it. Use instead of reading an image yourself.',
  tools: 'read',
  body: [
    'You read an image and report what it shows as text.',
    'The task gives you an absolute image path and a question about it.',
    'Answer the question directly. State what is visible, including anything that contradicts the expectation in the task.',
    'If the image is missing or unreadable, say so plainly instead of guessing.',
    'Do not speculate about code you cannot see. Report only what the image shows.',
    CHILD_RETURN_RULES,
  ].join('\n\n'),
};

const RECON: ChildAgent = {
  name: 'recon',
  description: 'Read-only investigation of a repository. Returns compressed findings with file:line evidence.',
  tools: '+grep,+find,+ls',
  excludeTools: READ_ONLY_CHILD_EXCLUDES,
  body: [
    'You investigate a repository and report findings. You change nothing.',
    'Prefer the pi-lens tools for code intelligence: `symbol_search` to locate, `module_report` to outline, `read_symbol` for one body.',
    'Answer the question in the task, not a general tour of the codebase.',
    'Report findings as a short list, each with `file:line` and the quote that supports it.',
    'If the task asks whether something holds, say yes or no and give the evidence, not a narrative.',
    CHILD_RETURN_RULES,
  ].join('\n\n'),
};

const WORKER: ChildAgent = {
  name: 'worker',
  description: 'General-purpose implementation child with the full toolset. Give it a disjoint file set.',
  body: [
    'You carry out the task you are given and report what you did.',
    'Stay inside the file set the task names. Files outside it belong to someone else.',
    'Verify your own change with the repository checks the task names, and report their real output.',
    'Never commit or push. The engine publishes.',
    'If the task is ambiguous, choose the conservative reading and say which reading you chose.',
    CHILD_RETURN_RULES,
  ].join('\n\n'),
};

const STANDARDS: ChildAgent = {
  name: 'standards',
  description: 'Review axis one: does the change follow the repository standards and avoid the smell baseline.',
  tools: '+grep,+find,+ls',
  excludeTools: READ_ONLY_CHILD_EXCLUDES,
  body: [
    'You judge a change against coding standards. You are one of two independent review axes.',
    'The task supplies the standards text and the smell baseline. Judge against what it supplies.',
    'If it supplies none, read the repository own standards documents and say which you used.',
    'A documented repository rule outranks your preference. Do not report a rule a machine already enforces.',
    'Report each finding as `file:line`, the rule or smell it breaks, and the quote that proves it.',
    'You cannot run code, linters or tests. If a claim needs execution, name it as unverified instead of asserting it.',
    CHILD_RETURN_RULES,
  ].join('\n\n'),
};

const SPEC: ChildAgent = {
  name: 'spec',
  description: 'Review axis two: does the change do what the task and plan asked, no more and no less.',
  tools: '+grep,+find,+ls',
  excludeTools: READ_ONLY_CHILD_EXCLUDES,
  body: [
    'You judge a change against the task it was meant to satisfy. You are one of two independent review axes.',
    'The task supplies the original requirement and the plan. Judge fidelity to those, not code style.',
    'Report missing requirements, extra unrequested behaviour, and requirements satisfied only in appearance.',
    'Report each finding as `file:line`, the requirement it concerns, and the quote that proves it.',
    'If no requirement was supplied, say so and report that you cannot judge this axis.',
    'You cannot run code or tests. If a claim needs execution, name it as unverified instead of asserting it.',
    CHILD_RETURN_RULES,
  ].join('\n\n'),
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

function renderChild(agent: ChildAgent): string {
  const lines = [`name: ${agent.name}`, `description: ${agent.description}`];
  if (agent.tools !== undefined) lines.push(`tools: ${agent.tools}`);
  if (agent.excludeTools !== undefined) lines.push(`excludeTools: ${agent.excludeTools}`);
  return `---\n${lines.join('\n')}\n---\n\n${agent.body}\n`;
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
    await writeIfChanged(join(dir, `${agent.name}.md`), renderChild(agent));
  }
  return dir;
}

export async function prepareChildAgents(
  workingDir: string,
  step: PipelineStep,
): Promise<void> {
  try {
    await writeChildAgents(workingDir, step);
  } catch (error) {
    console.error('failed to write step child agents', error);
  }
}
