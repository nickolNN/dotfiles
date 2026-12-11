import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedStage } from '@issue-resolver/shared';
import { PipelineStep } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import { stepChildAgents } from '../src/pi/child-agents';
import {
  buildStageCoordinatorPrompt,
  buildStageSoloPrompt,
  buildStageWorkerPrompt,
  buildStagedFinalCoordinatorPrompt,
  buildStepPrompt,
  type PrTarget,
  type StagePromptInput,
} from '../src/workflow/prompts';

const base = {
  issueTitle: 'KOS-1: fix the login screen',
  description: 'Task description',
  jiraText: null as string | null,
  context: 'Login fails after a password reset.',
  feedback: null as string | null,
  refinedPlan: null as string | null,
  repoPaths: ['/workspaces/issue-1/app'],
  workingDir: '/workspaces/issue-1',
  previousOutcome: null as string | null,
  reviewContext: null as string | null,
  devServerPort: 5100 as number | null,
  credentials: 'https://dev.example.com · robot · secret' as string | null,
  prTargets: [
    {
      path: '/workspaces/issue-1/app',
      repoUrl: 'https://git.example.com/scm/project/app.git',
      baseBranch: 'main',
      createMr: true,
    },
  ] as PrTarget[],
};

const stage: NormalizedStage = {
  index: 1,
  name: 'Collect context',
  task: 'collect the context',
  executors: 2,
  decomposition: ['frontend', 'backend'],
};

const stagedInput: StagePromptInput = {
  issueTitle: base.issueTitle,
  description: base.description,
  jiraText: base.jiraText,
  context: base.context,
  feedback: null,
  refinedPlan: 'Plan: do X, then Y',
  repoPaths: base.repoPaths,
  workingDir: base.workingDir,
  desiredResult: 'md',
  previousOutcome: null,
  attachmentPaths: [],
  credentials: base.credentials,
  devServerPort: base.devServerPort,
  prTargets: base.prTargets,
};

const steps = Object.values(PipelineStep);

function flat(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function placeholders(text: string): string[] {
  return text.match(/\{\{[A-Z_]+\}\}/g) ?? [];
}

describe('prompt rendering leaves no placeholder behind', () => {
  it('every step prompt is fully substituted, on a first attempt and on a retry', () => {
    for (const step of steps) {
      for (const attempt of [undefined, 2]) {
        const text = buildStepPrompt({ ...base, step, attempt });
        expect(placeholders(text), `${step} attempt ${attempt}`).toEqual([]);
      }
    }
  });

  it('every step prompt is fully substituted without optional inputs', () => {
    for (const step of steps) {
      const text = buildStepPrompt({
        ...base,
        step,
        credentials: null,
        devServerPort: null,
        prTargets: undefined,
        workingDir: undefined,
      });
      expect(placeholders(text), step).toEqual([]);
    }
  });

  it('every staged resolve variant is fully substituted', () => {
    const texts = [
      buildStageWorkerPrompt(stagedInput, stage, { index: 0, task: 'frontend' }, 2),
      buildStageWorkerPrompt(stagedInput, stage, { index: 0, task: 'all' }, 1, true),
      buildStageCoordinatorPrompt(stagedInput, stage, [
        { index: 0, summary: 'frontend done' },
      ]),
      buildStageSoloPrompt(stagedInput, stage),
      buildStagedFinalCoordinatorPrompt(stagedInput, {
        kind: 'stages',
        outcomes: [{ stage, outcome: 'stage 1 done' }],
      }),
      buildStagedFinalCoordinatorPrompt(stagedInput, {
        kind: 'wave',
        workers: [{ index: 1, summary: 'frontend done' }],
      }),
    ];

    for (const [index, text] of texts.entries()) {
      expect(placeholders(text), `variant ${index}`).toEqual([]);
    }
  });
});

describe('output contract: one durable record per fact', () => {
  const contract = buildStepPrompt({ ...base, step: PipelineStep.resolve });

  it('sends decisions to the archived JSON, not to a second copy in the narrative', () => {
    expect(flat(contract)).toContain(
      'the engine archives every step\'s JSON of the iteration into `report-<n>.md`',
    );
    expect(contract).toContain('Do not copy them into the');
    expect(contract).not.toContain(
      'a decision recorded only here never reaches the human',
    );
  });

  it('keeps scenarios, findings and decisions out of the narrative', () => {
    expect(flat(contract)).toContain(
      '`scenarios`, `findings` and `decisions` stay in the JSON',
    );
  });

  it('requires the three provenance points on every measurement', () => {
    expect(contract).toContain('**how** it was measured');
    expect(contract).toContain('**against what**');
    expect(contract).toContain('**on which artifact**');
  });

  it('lets a downstream step reuse documented evidence and exempts review and test', () => {
    expect(flat(contract)).toContain(
      'A fact is reusable when it carries all three provenance points',
    );
    expect(flat(contract)).toContain(
      '`review` and `test` exist to verify the change independently and are unaffected',
    );
  });

  it('bounds a scratch file to one write and forbids deliverable text in it', () => {
    expect(flat(contract)).toContain(
      'A scratch file is written once and never revised',
    );
    expect(flat(contract)).toContain(
      'No intermediate file may carry the text of a deliverable',
    );
  });

  it('reaches the downstream steps; refine, report and devops own their reuse policy', () => {
    const withReuse: PipelineStep[] = [
      PipelineStep.resolve,
      PipelineStep.review,
      PipelineStep.test,
      PipelineStep.pr,
    ];
    for (const step of steps) {
      const text = buildStepPrompt({ ...base, step });
      if (withReuse.includes(step)) {
        expect(text, step).toContain('Reusing an earlier step');
      } else {
        expect(text, step).not.toContain('Reusing an earlier step');
      }
      expect(text, step).not.toContain(
        'Also write them into your narrative',
      );
    }
  });
});

describe('pr step: the description is a file', () => {
  const text = buildStepPrompt({ ...base, step: PipelineStep.pr });

  it('names the description file and its per-repository form', () => {
    expect(text).toContain('iterations/<n>/mr-description.md');
    expect(text).toContain('iterations/<n>/mr-description-<repo>.md');
  });

  it('no longer asks for Markdown escaped into a JSON string', () => {
    expect(text).not.toContain('Markdown in a JSON string');
    expect(flat(text)).toContain(
      'you never escape Markdown into a JSON string',
    );
  });

  it('keeps description in the JSON only as a fallback', () => {
    expect(flat(text)).toContain(
      'is a fallback the backend uses only when no description file exists',
    );
  });

  it('writes the description once instead of drafting it in a scratch file', () => {
    expect(flat(text)).toContain(
      'write it once, and do not draft the text in a scratch file first',
    );
  });

  it('reads the hand-off before the diff and opens a file diff only on a gap', () => {
    expect(flat(text)).toContain('Read the hand-off first');
    expect(flat(text)).toContain(
      'only where the hand-off does not tell you what that file\'s change does',
    );
    expect(text).not.toContain('read them in full');
  });
});

describe('every prompt names children by their real id', () => {
  const promptsDir = join(__dirname, '..', '..', 'prompts');
  const shortNames = [
    ...new Set(
      Object.values(PipelineStep).flatMap((step) =>
        stepChildAgents(step).map((agent) => agent.name),
      ),
    ),
  ];

  it('leaves no unprefixed child name in any prompt', () => {
    for (const file of readdirSync(promptsDir)) {
      if (!file.endsWith('.md')) continue;
      const text = readFileSync(join(promptsDir, file), 'utf-8');
      for (const name of shortNames) {
        expect(text, `${file} names \`${name}\``).not.toContain(`\`${name}\``);
      }
    }
  });
});

describe('report step: facts from JSON, check before the write', () => {
  const text = buildStepPrompt({ ...base, step: PipelineStep.report });

  it('takes structured facts from the archived step JSON', () => {
    expect(flat(text)).toContain(
      'Structured facts come from the step JSON',
    );
    expect(flat(text)).toContain(
      'the full JSON of **every** step of that iteration',
    );
  });

  it('cites a documented measurement instead of re-deriving it', () => {
    expect(flat(text)).toContain(
      'A documented measurement is verified — cite it, do not redo it',
    );
  });

  it('runs the self-check before writing, not as a licence to revise', () => {
    expect(text).toContain('Final self-check — run before you write');
    expect(text).not.toContain('If one fails, fix the file');
  });
});