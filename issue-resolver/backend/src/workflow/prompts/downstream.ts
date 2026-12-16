import { PipelineStep } from '@issue-resolver/shared';

const PIPELINE_ORDER: readonly PipelineStep[] = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
  PipelineStep.test,
  PipelineStep.pr,
  PipelineStep.manager,
];

export interface VerificationGate {
  step: PipelineStep;
  label: string;
  description: string;
}

const VERIFICATION_STEPS: readonly VerificationGate[] = [
  { step: PipelineStep.review, label: 'Review', description: 'independent code review (source code only).' },
  { step: PipelineStep.test, label: 'Test', description: 'runtime/browser verification (Playwright).' },
];

export function downstreamVerification(
  pipelineSteps: PipelineStep[] | undefined,
  step: PipelineStep,
): VerificationGate[] {
  if (!pipelineSteps || pipelineSteps.length === 0) return [];
  const from = PIPELINE_ORDER.indexOf(step);
  return VERIFICATION_STEPS.filter(
    (gate) => PIPELINE_ORDER.indexOf(gate.step) > from && pipelineSteps.includes(gate.step),
  );
}

const SCOPED_VERIFICATION_LADDER =
  'typecheck, lint with autofix, and the tests covering those files — named test ' +
  "files or the runner's related-test selection";

const FULL_SUITE_GATE =
  'the FULL test suite and — when the change is user-visible — an end-to-end check of it';

export function refinePipelineAwareness(pipelineSteps?: PipelineStep[]): string[] {
  if (!pipelineSteps || pipelineSteps.length === 0) return [];
  const gates = downstreamVerification(pipelineSteps, PipelineStep.refine);
  const lines: string[] = [''];
  if (gates.length > 0) {
    lines.push(
      'The following verification steps run AFTER the execution (resolve) step:',
      ...gates.map((gate) => `  - ${gate.label}: ${gate.description}`),
      'Coordinate your plan with these steps — plan only the verification they',
      'leave to resolve; do NOT duplicate their work.',
    );
  }
  if (pipelineSteps.includes(PipelineStep.test)) {
    lines.push(
      'A `test` step is in this pipeline: keep the checks you plan for resolve to',
      `the files the change touches: ${SCOPED_VERIFICATION_LADDER}.`,
      'Do NOT bake a full-suite run, a verification build or a browser pass into',
      'the plan or its acceptance criteria: the `test` step owns them, and a',
      'criterion demanding them of resolve is a plan defect.',
    );
  } else {
    lines.push(
      'No `test` step is in this pipeline — the resolve step is the FINAL',
      `verification gate: plan ${FULL_SUITE_GATE} there.`,
    );
  }
  lines.push(
    'Never assign engine-owned actions to a step: pushing and opening or editing a',
    'merge request belong to the engine, not to an agent. A plan ordering a step to',
    'push is rejected.',
  );
  return lines;
}

export function resolveDownstreamAwareness(pipelineSteps?: PipelineStep[]): string[] {
  const gates = downstreamVerification(pipelineSteps, PipelineStep.resolve);
  const lines: string[] = [''];
  if (gates.length > 0) {
    lines.push(
      'Downstream verification steps run AFTER you — do NOT duplicate them:',
      ...gates.map((gate) => `  - ${gate.label}: ${gate.description}`),
    );
  }
  if (pipelineSteps?.includes(PipelineStep.test)) {
    lines.push(
      'A `test` step runs after you: verify ONLY what you touched —',
      `${SCOPED_VERIFICATION_LADDER}. Do NOT run the full suite, a verification`,
      'build, or a browser pass; the `test` step owns them. If the brief demands',
      'them of you, name the conflict in `findings` instead.',
    );
  } else {
    lines.push(
      'No `test` step follows you — your own verification is the FINAL gate: run',
      `${FULL_SUITE_GATE} before reporting pass.`,
    );
  }
  return lines;
}

function scopedResolveAwareness(
  pipelineSteps: PipelineStep[] | undefined,
  scope: string,
): string[] {
  const gates = downstreamVerification(pipelineSteps, PipelineStep.resolve);
  const lines: string[] = [''];
  if (gates.length > 0) {
    lines.push(
      'Downstream verification steps run AFTER the resolve step — do NOT duplicate them:',
      ...gates.map((gate) => `  - ${gate.label}: ${gate.description}`),
    );
  }
  if (pipelineSteps?.includes(PipelineStep.test)) {
    lines.push(
      `A \`test\` step is in this pipeline: keep to the files your ${scope} touches —`,
      `${SCOPED_VERIFICATION_LADDER}. No full suite, no verification build, no`,
      'browser pass: the dedicated steps verify the integrated result.',
    );
  } else {
    lines.push(
      `No \`test\` step follows the resolve step — verify ONLY your ${scope}'s files`,
      `(${SCOPED_VERIFICATION_LADDER}). Your scoped check feeds the FINAL gate:`,
      'the final lead runs the FULL test suite once — never run it yourself.',
    );
  }
  return lines;
}

export function workerDownstreamAwareness(pipelineSteps?: PipelineStep[]): string[] {
  return scopedResolveAwareness(pipelineSteps, 'sub-task');
}

export function stageDownstreamAwareness(pipelineSteps?: PipelineStep[]): string[] {
  return scopedResolveAwareness(pipelineSteps, 'stage');
}