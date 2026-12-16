import {
  MAX_PIPELINE_ATTEMPTS,
  maxExecutorsFor,
  type DesiredResult,
  type StepReportScenario,
  PipelineStep,
} from '@issue-resolver/shared';
import type { RepoChangeDigest } from '../../git/service';
import { refinePipelineAwareness, resolveDownstreamAwareness } from './downstream';
import {
  attachmentsBlock,
  DEPENDENCIES_PREPARED,
  credentialsBlock,
  devServerBlock,
  outputContract,
  parallelismBlock,
  pipelineLine,
  previousOutcomeBlock,
  refinedPlanBlock,
  reposBlock,
  taskContext,
  withSharedFragments,
  workingFolderBlock,
  workingStateBlock,
  type PrTarget,
} from './fragments';
import { prSkillBlock, readPrompt, render } from './loader';
import { skillRouting } from './skill-routing';

export interface StepPromptInput {
  step: PipelineStep;
  issueTitle: string;
  description: string;
  jiraText: string | null;
  reviewContext?: string | null;
  context: string;
  feedback: string | null;
  repoPaths: string[];
  refinedPlan?: string | null;
  desiredResult?: DesiredResult;
  attachmentPaths?: string[];
  previousOutcome?: string | null;
  pipelineSteps?: PipelineStep[];
  devServerPort?: number | null;
  credentials?: string | null;
  prTargets?: PrTarget[];
  workerCount?: number;
  stateDigest?: RepoChangeDigest[];
  iterationCount?: number;
  iterationNarrativesDir?: string;
  workingDir?: string;
  attempt?: number;
  autonomous?: boolean;
  resolveScenarios?: StepReportScenario[];
}

function attemptLimitBlock(): string {
  return [
    'A `fail` with a `major` or `critical` finding sends the change back to',
    'development. `minor`, `low` and `info` findings are recorded and the pipeline',
    'moves on. The iteration gets',
    `${MAX_PIPELINE_ATTEMPTS} development attempts in total; while blocking findings`,
    'remain and the budget is used up, the run stops as `failed` with a diagnosis',
    'instead of starting another cycle — it never waits for a human. Report the honest verdict',
    'even on the last attempt — exhausting the budget is the system\'s problem,',
    'not a reason to inflate a severity or to soften one.',
  ].join('\n');
}

function verificationModeBlock(attempt?: number, execution = true): string {
  const current = attempt ?? 1;
  const executionStep = execution
    ? "3. Run the repository's own build and tests."
    : '3. Name what only execution can settle in `summary` for the `test` step — this step cannot run builds or tests.';
  if (current <= 1) {
    const gate = execution
      ? [
          "Run the repository's own build and test suite ONCE — a regression gate",
          'that includes the tests resolve added. Then verify the plan\'s acceptance',
          "criteria and resolve's reported scenarios in the running application.",
        ]
      : [
          "Verify the plan's acceptance criteria and resolve's reported scenarios",
          'against the change itself — this step cannot run builds or tests; name',
          'what only execution can settle in `summary` for the `test` step.',
        ];
    return [
      '## Verification mode',
      '',
      `This is verification attempt 1 of ${MAX_PIPELINE_ATTEMPTS}:`,
      ...gate,
      "Scenarios come from the plan and resolve's report; confirm them. Put",
      'every defect into `findings`.',
    ].join('\n');
  }
  const recheck = execution
    ? 'Re-run the suite and re-check the named findings; a round that touched only'
    : 'Re-check the named findings; a round that touched only';
  return [
    '## Verification mode',
    '',
    `This is verification attempt ${current} of ${MAX_PIPELINE_ATTEMPTS} — a`,
    're-verification round, not a fresh audit:',
    '',
    '1. Re-check the findings the previous round handed you (the previous-step',
    '   feedback above lists them), one by one: fixed or not.',
    '2. Check the paths those findings name plus the code this round used to close',
    '   them. The rest of the change set was accepted in an earlier round: a',
    '   finding there is `minor`, not a blocker.',
    executionStep,
    '',
    'Anything you notice outside that surface goes into `findings` as `info`/`low`/',
    '`minor`; it is recorded but does not start another development round.',
    `${recheck} prose gets the prose re-check. When the feedback lists no`,
    'findings, treat this as the first round. Say in `summary` what you re-ran',
    'and what came from the earlier pass.',
    '',
    'If every finding of the previous round is closed and no blocker remains,',
    'report `pass` — even if an improvement can be imagined. Finding nothing is a',
    'result, not a failed verification.',
    'A scenario that only execution can check does not belong in `findings`:',
    'name it in `summary` for the `test` step, or as a risk left untested when',
    'this pipeline has no `test` step.',
  ].join('\n');
}

function resolveScenariosBlock(scenarios?: StepReportScenario[]): string {
  if (!scenarios || scenarios.length === 0) return '';
  const lines = [
    "Resolve's reported scenarios — claims to confirm in the running application:",
    '',
  ];
  for (const scenario of scenarios) {
    const detail = [scenario.expected, scenario.actual, scenario.details]
      .filter((part): part is string => Boolean(part?.trim()))
      .join(' — ');
    lines.push(detail ? `- ${scenario.name}: ${detail}` : `- ${scenario.name}`);
  }
  return lines.join('\n');
}

function prTargetsBlock(targets?: PrTarget[]): string {
  if (!targets || targets.length === 0) {
    return 'No repositories in this task — there is nothing to publish.';
  }
  return targets
    .map((target) => {
      const publish = target.createMr
        ? 'yes'
        : 'no (the result stays as files in the working folder)';
      return `- ${target.path} — repository_url \`${target.repoUrl}\`, base \`${target.baseBranch}\`, create MR: ${publish}`;
    })
    .join('\n');
}

function iterationNarrativesBlock(iterationCount: number): string {
  if (iterationCount <= 0) {
    return '(No iteration narratives available — the pipeline produced no iterations.)';
  }
  const lines: string[] = [
    'The following folders are at the working-folder root. Each contains',
    'per-step narratives written by the pipeline steps of that iteration.',
    'The files are `.<step>.md` (e.g. `.refine.md`, `.resolve.md`,',
    '`.review.md`, `.test.md`, `.pr.md`). The reading order is set by the',
    'report contract above: engine summaries first, a narrative only for a',
    'fact the JSON lacks.',
    '',
  ];
  for (let i = 1; i <= iterationCount; i++) {
    lines.push(
      `- \`iterations/${i}/\` — iteration ${i} narratives:`,
      '  `.<step>.md` files for each pipeline step that ran in this iteration.',
    );
  }
  return lines.join('\n');
}

type StepBodyBuilder = (input: StepPromptInput) => string;

function refineAutonomousBlock(): string {
  return [
    '## AUTONOMOUS RE-PLAN — no human is available',
    '',
    'This refine runs without the user: they planned the task and walked away.',
    'The `round` and `question` tools are DISABLED — do not try to ask anything.',
    'Skip section 2 (Interview) entirely. A downstream step hit a plan-level',
    'blocker (the approach itself is wrong, not the code); the blocking findings',
    'are in the feedback below. Your job:',
    '',
    '1. Read the existing `plan.md` and the blocking findings.',
    '2. Revise `plan.md` yourself to resolve the blocker. Keep the decisions the',
    '   human already settled unless the blocker forces a change; where a new',
    '   decision is needed, take the conservative, reversible option.',
    '3. Record the consequential and irreversible choices in the `decisions`',
    '   array of `.issue-step-result.json`, so the human can review them',
    '   afterwards; routine reversible defaults need no entry.',
    '4. Re-decide the `execution` shape if the revision changes it, and rewrite',
    '   `plan.md` — decisions and the split near the top, no size trimming.',
    '',
    'Do not park for input and do not report `blocked` — there is no one to answer.',
    'Produce the revised plan and a `pass` verdict.',
  ].join('\n');
}

/** Fragments a step reads on top of its body: the severity ladder is not resolve's job. */
const STEP_FRAGMENTS: Partial<Record<PipelineStep, string[]>> = {
  [PipelineStep.refine]: ['lens.md'],
  [PipelineStep.resolve]: ['lens.md', 'resolve-tdd.md', 'browser-driving-brief.md'],
  [PipelineStep.review]: ['lens.md', 'severity.md', 'review-standards.md'],
  [PipelineStep.test]: ['lens.md', 'severity.md', 'browser-driving.md'],
};

const STEP_BODIES: Record<PipelineStep, StepBodyBuilder> = {
  refine: (input) => {
    const cap = maxExecutorsFor(input.workerCount);
    return render(readPrompt('step-refine.md'), {
      MAX_EXECUTORS: String(cap),
      PARALLELISM: parallelismBlock(cap),
      DOWNSTREAM_AWARENESS: refinePipelineAwareness(input.pipelineSteps).join('\n'),
    });
  },

  resolve: (input) =>
    render(readPrompt('step-resolve-single.md'), {
      REPO_GUIDANCE:
        input.repoPaths.length > 0
          ? `Work in the repository working paths above.\n${DEPENDENCIES_PREPARED}`
          : '',
      CREDENTIALS: credentialsBlock(input.credentials),
      DOWNSTREAM_AWARENESS: resolveDownstreamAwareness(input.pipelineSteps).join('\n'),
    }),

  review: (input) =>
    render(readPrompt('step-review.md'), {
      REVIEW_CONTEXT: input.reviewContext
        ? `Reviewer context (focus points, regression risks, or acceptance\ncriteria from the task owner) — check each of them explicitly:\n${input.reviewContext}`
        : '',
      VERIFICATION_MODE: verificationModeBlock(input.attempt, false),
    }),

  test: (input) => {
    const body = render(readPrompt('step-test.md'), {
      DEV_SERVER: devServerBlock(input.devServerPort),
      CREDENTIALS: credentialsBlock(input.credentials),
      ATTEMPT_LIMIT: attemptLimitBlock(),
      VERIFICATION_MODE: verificationModeBlock(input.attempt),
    });
    const scenarios = resolveScenariosBlock(input.resolveScenarios);
    return scenarios ? `${body}\n\n${scenarios}` : body;
  },

  pr: (input) =>
    render(readPrompt('step-pr.md'), {
      PR_TARGETS: prTargetsBlock(input.prTargets),
      PR_SKILL: prSkillBlock(),
    }),

  report: (input) => {
    const iterationCount = input.iterationCount ?? 0;
    return render(readPrompt('step-report.md'), {
      ITERATION_NARRATIVES: iterationNarrativesBlock(iterationCount),
    });
  },

  devops: () => 'DevOps step — prompt built by loadDevOpsPrompt in devops.ts',
};

export function buildStepPrompt(input: StepPromptInput): string {
  const lines: string[] = [
    `Pipeline step: ${input.step}.`,
    ...(input.step === PipelineStep.refine && input.autonomous
      ? ['', refineAutonomousBlock()]
      : []),
    ...pipelineLine(input.pipelineSteps),
    '',
    taskContext(input),
    '',
    reposBlock(input.repoPaths, input.devServerPort, {
      prTargets: input.prTargets,
    }),
  ];

  const attachments = attachmentsBlock(input.attachmentPaths);
  if (attachments) lines.push('', attachments);

  const state = workingStateBlock(input.stateDigest);
  if (state) lines.push('', state);

  const working = workingFolderBlock(input.workingDir);
  if (working) lines.push('', working);

  const plan = input.step === PipelineStep.refine ? '' : refinedPlanBlock(input.refinedPlan);
  if (plan) lines.push('', plan);

  const routing = skillRouting(input.step);
  if (routing !== null) lines.push('', routing);

  lines.push('', STEP_BODIES[input.step](input));

  const previousOutcome = previousOutcomeBlock(input.previousOutcome);
  if (previousOutcome) lines.push('', previousOutcome);

  const withFragments = withSharedFragments(
    lines.join('\n'),
    input.step,
    STEP_FRAGMENTS[input.step] ?? [],
  );
  return [withFragments, outputContract(input.step, input.workingDir)].join('\n\n');
}