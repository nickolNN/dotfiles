import { ChangeClass, FindingKind, StepRunStatus } from './status';
import { blockingFindings } from './step-result';
import type { StepReport } from './types/step';
import { PipelineStep } from './types/pipeline';

export const StepTransitionKind = Object.freeze({
  advance: 'advance',
  retry_resolve: 'retry_resolve',
  replan: 'replan',
  iteration_failed: 'iteration_failed',
} as const);
export type StepTransitionKind =
  (typeof StepTransitionKind)[keyof typeof StepTransitionKind];

export type StepTransition =
  | {
      kind: typeof StepTransitionKind.advance;
      nextStep: PipelineStep | null;
      iterationCompleted: boolean;
    }
  | { kind: typeof StepTransitionKind.retry_resolve; attempt: number }
  | { kind: typeof StepTransitionKind.replan; attempt: number }
  | {
      kind: typeof StepTransitionKind.iteration_failed;
      failedStep: PipelineStep;
    };

export interface StepTransitionInput {
  steps: PipelineStep[];
  currentStep: PipelineStep;
  result: 'success' | 'failed';
  attempt: number;
  maxAttempts?: number;
  report?: StepReport | null;
}

export const MAX_PIPELINE_ATTEMPTS = 5;

export const REFINED_PLAN_CHAR_LIMIT = 12_000;

export const SELF_RETRY_STEPS: ReadonlySet<PipelineStep> = new Set([
  PipelineStep.refine,
  PipelineStep.resolve,
]);

export const MAX_SELF_RETRIES: Readonly<Partial<Record<PipelineStep, number>>> = {
  [PipelineStep.refine]: 3,
  [PipelineStep.resolve]: 3,
};

const TERMINAL_FAILURE_STEPS: readonly PipelineStep[] = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.pr,
];

function advanceFrom(
  steps: PipelineStep[],
  currentStep: PipelineStep,
): StepTransition {
  const index = steps.indexOf(currentStep);
  const nextStep = index >= 0 ? steps[index + 1] ?? null : null;
  return {
    kind: StepTransitionKind.advance,
    nextStep,
    iterationCompleted: nextStep === null,
  };
}

/**
 * Downstream steps a resolve change class makes unnecessary. `none` skips
 * review/test/pr; `docs` skips only test (review checks the doc change, pr opens
 * the MR); `code` skips nothing. Absent class skips nothing.
 */
export function changeClassSkips(
  step: PipelineStep,
  changeClass: ChangeClass | null | undefined,
): boolean {
  if (!changeClass) return false;
  if (changeClass === ChangeClass.none) {
    return (
      step === PipelineStep.review ||
      step === PipelineStep.test ||
      step === PipelineStep.pr
    );
  }
  if (changeClass === ChangeClass.docs) {
    return step === PipelineStep.test;
  }
  return false;
}

export function nextStepDecision(input: StepTransitionInput): StepTransition {
  const { steps, currentStep, result, attempt, report } = input;
  const maxAttempts = input.maxAttempts ?? MAX_PIPELINE_ATTEMPTS;

  if (result === StepRunStatus.success) {
    return advanceFrom(steps, currentStep);
  }

  if (TERMINAL_FAILURE_STEPS.includes(currentStep)) {
    return {
      kind: StepTransitionKind.iteration_failed,
      failedStep: currentStep,
    };
  }

  if (!steps.includes(PipelineStep.resolve)) {
    return {
      kind: StepTransitionKind.iteration_failed,
      failedStep: currentStep,
    };
  }

  const blocking = blockingFindings(report);
  if (blocking.length === 0) {
    return advanceFrom(steps, currentStep);
  }

  if (blocking.some((finding) => finding.kind === FindingKind.decision)) {
    return {
      kind: StepTransitionKind.iteration_failed,
      failedStep: currentStep,
    };
  }

  const nextAttempt = attempt + 1;
  if (nextAttempt > maxAttempts) {
    return {
      kind: StepTransitionKind.iteration_failed,
      failedStep: currentStep,
    };
  }
  if (
    blocking.some((finding) => finding.kind === FindingKind.plan) &&
    steps.includes(PipelineStep.refine)
  ) {
    return { kind: StepTransitionKind.replan, attempt: nextAttempt };
  }
  return { kind: StepTransitionKind.retry_resolve, attempt: nextAttempt };
}