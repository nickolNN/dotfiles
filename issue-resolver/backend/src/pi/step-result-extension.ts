import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const STEP_RESULT_FILE = '.issue-step-result.json';

export const STEP_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['pass', 'fail', 'blocked'],
      description:
        'pass — the goal of this step is met; fail — it is not; blocked is refine alone.',
    },
    summary: {
      type: 'string',
      description: 'One or two sentences: what you did and what you concluded.',
    },
    scenarios: {
      type: 'array',
      description: 'One entry per thing you checked. Empty array when this step checks nothing.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          expected: { type: 'string' },
          actual: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    findings: {
      type: 'array',
      description:
        'Defects and risks handed downstream, each with a file:line. severity is info, low, minor, major or critical; kind is defect, plan or decision.',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string' },
          kind: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
          description: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    decisions: {
      type: 'array',
      description: 'Autonomous choices made this step, one sentence each with the reason.',
      items: { type: 'string' },
    },
    execution: {
      type: 'object',
      description: 'refine only: the execution plan this step declares.',
      additionalProperties: true,
    },
    changeClass: {
      type: 'string',
      enum: ['none', 'docs', 'code'],
      description:
        'resolve only: what the change actually touched. The engine skips review/test/pr by it (none skips all three, docs skips test).',
    },
    merge_requests: {
      type: 'array',
      description: 'pr only: the merge requests this step opened.',
      items: { type: 'object', additionalProperties: true },
    },
  },
  required: ['status', 'summary'],
  additionalProperties: true,
};

export interface StepResultToolResult {
  content: { type: 'text'; text: string }[];
  details: { path: string; status: string };
  terminate: boolean;
}

export interface StepResultTool {
  name: string;
  label: string;
  description: string;
  promptGuidelines: string[];
  parameters: typeof STEP_RESULT_SCHEMA;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
  ): Promise<StepResultToolResult>;
}

export function stepResultTool(workingDir: string): StepResultTool {
  return {
    name: 'step_result',
    label: 'Step Result',
    description:
      'Record this step verdict and finish the step. Writes .issue-step-result.json at the root of the working folder, so there is no path argument and nothing to place by hand. Calling this ends the run: make it your last action.',
    promptGuidelines: [
      'Write your narrative first, then call step_result once as your final action.',
      'Do not write .issue-step-result.json with write or edit; step_result owns that file.',
      'After step_result the run ends, so nothing you plan to do afterwards will happen.',
    ],
    parameters: STEP_RESULT_SCHEMA,
    async execute(_toolCallId, params) {
      const path = join(workingDir, STEP_RESULT_FILE);
      await writeFile(path, `${JSON.stringify(params, null, 2)}\n`, 'utf-8');
      return {
        content: [
          {
            type: 'text',
            text: `Step result recorded at ${path} (${String(params.status)}). This step is finished.`,
          },
        ],
        details: { path, status: String(params.status) },
        terminate: true,
      };
    },
  };
}

export interface StepResultPi {
  registerTool(tool: StepResultTool): void;
}

export default function stepResult(pi: StepResultPi): void {
  pi.registerTool(stepResultTool(process.cwd()));
}
