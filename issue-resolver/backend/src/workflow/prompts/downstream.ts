import { PipelineStep } from '@issue-resolver/shared';

const PIPELINE_ORDER: readonly PipelineStep[] = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
  PipelineStep.test,
  PipelineStep.pr,
  PipelineStep.report,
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

export function refinePipelineAwareness(pipelineSteps?: PipelineStep[]): string[] {
  if (!pipelineSteps || pipelineSteps.length === 0) return [];
  const gates = downstreamVerification(pipelineSteps, PipelineStep.refine);
  const lines: string[] = [''];
  if (gates.length > 0) {
    lines.push(
      'The following verification steps run AFTER the execution (resolve) step:',
      ...gates.map((gate) => `  - ${gate.label}: ${gate.description}`),
      'Coordinate your plan with these steps — do NOT duplicate their work.',
    );
  }
  if (pipelineSteps.includes(PipelineStep.test)) {
    lines.push(
      'A `test` step is in this pipeline: keep the checks you plan for resolve to',
      'the files the change touches — typecheck, lint, and the tests covering those',
      'files. Do NOT bake a full-suite run, a verification build or a browser pass',
      'into the plan or its acceptance criteria: the `test` step owns them, and a',
      'criterion demanding them of resolve is a plan defect.',
    );
  } else {
    lines.push(
      'No `test` step is in this pipeline — the resolve step is the FINAL',
      'verification gate: plan the FULL test suite and an end-to-end check there.',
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
      'A `test` step runs after you: verify ONLY what you touched — typecheck, lint',
      'with autofix on those files, and the tests that cover them (named test files',
      "or the runner's related-test selection). Do NOT run the full suite, a",
      'verification build, or a browser pass; the `test` step owns them. If the',
      'brief demands them of you, name the conflict in `findings` instead.',
    );
  } else {
    lines.push(
      'No `test` step follows you — your own verification is the FINAL gate: run',
      'the FULL test suite and check the change end to end before reporting pass.',
    );
  }
  return lines;
}

export function workerDownstreamAwareness(pipelineSteps?: PipelineStep[]): string[] {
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
      'A `test` step is in this pipeline: keep to the files your sub-task touches —',
      'typecheck, lint, and the tests covering those files. No full suite, no',
      'verification build, no browser pass: the dedicated steps verify the',
      'integrated result.',
    );
  } else {
    lines.push(
      'No `test` step follows the resolve step — your own check of your sub-task is',
      'part of the FINAL gate, so make it thorough, full suite included.',
    );
  }
  return lines;
}