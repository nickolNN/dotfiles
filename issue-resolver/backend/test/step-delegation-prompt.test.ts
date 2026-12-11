import type { NormalizedStage, PipelineStep } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import {
  STEP_SYSTEM_APPEND,
  buildStageCoordinatorPrompt,
  buildStageSoloPrompt,
  buildStageWorkerPrompt,
  buildStagedFinalCoordinatorPrompt,
  buildStepPrompt,
  type StagePromptInput,
} from '../src/workflow/prompts';
import { stepChildAgents } from '../src/pi/child-agents';

const base = {
  issueTitle: 'Fix the sign-in form',
  description: 'A description of the task',
  jiraText: null as string | null,
  context: 'The user cannot sign in after a password reset.',
  feedback: null as string | null,
  refinedPlan: null as string | null,
  repoPaths: ['/workspaces/issue-1/app'],
  desiredResult: undefined as 'md' | 'html' | undefined,
  attachmentPaths: undefined as string[] | undefined,
  workingDir: '/workspaces/issue-1' as string | undefined,
  previousOutcome: null as string | null,
  reviewContext: null as string | null,
  pipelineSteps: undefined as PipelineStep[] | undefined,
  devServerPort: null as number | null | undefined,
  credentials: null as string | null | undefined,
  prTargets: undefined,
  workerCount: undefined as number | undefined,
  iterationCount: undefined as number | undefined,
  attempt: undefined as number | undefined,
};

function prompt(step: PipelineStep, overrides: Partial<typeof base> = {}): string {
  return buildStepPrompt({ ...base, step, ...overrides });
}

const stage: NormalizedStage = {
  index: 1,
  name: 'Context gathering',
  task: 'Collect the context',
  executors: 1,
  decomposition: [],
};

const stagedInput: StagePromptInput = {
  issueTitle: base.issueTitle,
  description: base.description,
  jiraText: null,
  context: base.context,
  feedback: null,
  refinedPlan: 'Plan: do X, then Y',
  repoPaths: base.repoPaths,
  desiredResult: 'md',
  previousOutcome: null,
  attachmentPaths: [],
};

const STEPS: PipelineStep[] = [
  'refine',
  'resolve',
  'review',
  'test',
  'pr',
  'report',
  'devops',
];

describe('delegation fragment', () => {
  it('names every child of the step in that step prompt', () => {
    for (const step of STEPS) {
      const text = prompt(step);
      expect(text).toContain('subagent');
      for (const agent of stepChildAgents(step)) {
        expect(text).toContain(`\`ir-${agent.name}\``);
        expect(text).toContain(agent.description);
      }
    }
  });

  it('never leaves an unrendered roster placeholder', () => {
    for (const step of STEPS) {
      expect(prompt(step)).not.toContain('{{CHILD_ROSTER}}');
    }
    const stageTexts = [
      buildStageWorkerPrompt(stagedInput, stage, { index: 0, task: 'frontend' }, 1),
      buildStageCoordinatorPrompt(stagedInput, stage, []),
      buildStageSoloPrompt(stagedInput, stage),
      buildStagedFinalCoordinatorPrompt(stagedInput, { kind: 'stages', outcomes: [] }),
    ];
    for (const text of stageTexts) {
      expect(text).not.toContain('{{CHILD_ROSTER}}');
      expect(text).toContain('`ir-viewer`');
      expect(text).toContain('`ir-worker`');
    }
  });

  it('offers a writing worker to resolve but not to review', () => {
    expect(prompt('resolve')).toContain('`ir-worker`');
    const review = prompt('review');
    expect(review).not.toContain('`ir-worker`');
    expect(review).toContain('`ir-standards`');
    expect(review).toContain('`ir-spec`');
  });

  it('tells every step to hand images to viewer instead of reading them', () => {
    for (const step of STEPS) {
      expect(prompt(step)).toContain('Never read an image yourself');
    }
  });

  it('keeps the deliverable with the step while a child answers in text', () => {
    expect(STEP_SYSTEM_APPEND).toContain('A child you delegate to');
    expect(STEP_SYSTEM_APPEND).toContain('its text answer is its result');
    expect(prompt('resolve')).toContain('You own the deliverable and the verdict');
  });
});

describe('review execution boundary', () => {
  it('hands execution to the test step instead of ordering a build it cannot run', () => {
    const text = prompt('review', { attempt: 2 });
    expect(text).not.toContain("Run the repository's own build and tests");
    expect(text).toContain('for the `test` step');
  });

  it('still orders the build and tests for the test step', () => {
    expect(prompt('test', { attempt: 2 })).toContain(
      "Run the repository's own build and tests",
    );
  });

  it('states that review children cannot execute either', () => {
    expect(prompt('review')).toContain('Your children are read-only too');
  });
});

describe('refine sizing', () => {
  it('sizes the shape by separability, redo cost and coherence', () => {
    const text = prompt('refine').replace(/\s+/g, ' ');
    expect(text).toContain(
      'several separable deliverables → several `stages` of ONE executor each',
    );
    expect(text).toContain('independent parts that are cheap to redo → one wave');
    expect(text).toContain('a genuinely coherent small change → `single`');
  });
});

describe('review axis isolation', () => {
  it('runs the two axes as two children in one call', () => {
    const text = prompt('review').replace(/\s+/g, ' ');
    expect(text).toContain('two isolated contexts');
    expect(text).toContain('two children in one call');
    expect(text).toContain('They may run at the same time');
    expect(text).toContain('neither sees the other');
    expect(text).toContain('you own the merged verdict');
  });

  it('briefs each axis with the baseline pasted verbatim', () => {
    const text = prompt('review').replace(/\s+/g, ' ');
    expect(text).toContain('pasted verbatim');
    expect(text).toContain('a child cannot read this prompt');
    expect(text).toContain('the contents of `docs/REVIEW-EXCEPTIONS.md`');
  });

  it('keeps a fallback when the children are unavailable', () => {
    expect(prompt('review').replace(/\s+/g, ' ')).toContain(
      'If the children are unavailable',
    );
  });

  it('merges without re-ranking a child finding away', () => {
    expect(prompt('review').replace(/\s+/g, ' ')).toContain(
      'never a re-ranking that drops what one child raised',
    );
  });
});

describe('shared fragment deixis', () => {
  it('names the working folder without pointing at a block above', () => {
    for (const step of STEPS) {
      expect(prompt(step)).not.toContain('block above states its absolute path');
    }
    expect(prompt('resolve').replace(/\s+/g, ' ')).toContain(
      'it writes `/workspaces/issue-1/.issue-step-result.json`',
    );
  });

  it('prefers the terminating tool and keeps a fallback for an older spawn', () => {
    for (const step of STEPS) {
      const text = prompt(step).replace(/\s+/g, ' ');
      expect(text).toContain('If `step_result` is in your tools, call it once as your last action');
      expect(text).toContain('Without that tool, write the file yourself');
    }
  });
});
