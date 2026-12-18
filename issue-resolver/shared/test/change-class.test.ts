import { describe, expect, it } from 'vitest';

import { parseStepReport } from '../src/step-result';
import { ChangeClass } from '../src/status';
import { PipelineStep } from '../src/types';
import { changeClassSkips } from '../src/workflow';

const verificationSteps: PipelineStep[] = [
  PipelineStep.review,
  PipelineStep.test,
  PipelineStep.pr,
];
const allSteps: PipelineStep[] = [
  PipelineStep.refine,
  PipelineStep.resolve,
  ...verificationSteps,
];

describe('parseStepReport — changeClass', () => {
  it('keeps a valid changeClass', () => {
    for (const changeClass of [
      ChangeClass.none,
      ChangeClass.docs,
      ChangeClass.code,
    ]) {
      const parsed = parseStepReport(
        JSON.stringify({ status: 'pass', summary: 'ok', changeClass }),
      );
      expect(parsed?.changeClass).toBe(changeClass);
    }
  });

  it('drops an invalid or absent changeClass', () => {
    const raws = [
      { status: 'pass', summary: 'ok' },
      { status: 'pass', summary: 'ok', changeClass: 'prose' },
      { status: 'pass', summary: 'ok', changeClass: 'CODE' },
      { status: 'pass', summary: 'ok', changeClass: null },
      { status: 'pass', summary: 'ok', changeClass: 7 },
    ];
    for (const raw of raws) {
      const parsed = parseStepReport(JSON.stringify(raw));
      expect(parsed).not.toBeNull();
      expect(parsed?.changeClass).toBeUndefined();
    }
  });
});

describe('changeClassSkips', () => {
  it('none skips review, test and pr', () => {
    for (const step of verificationSteps) {
      expect(changeClassSkips(step, ChangeClass.none)).toBe(true);
    }
  });

  it('docs skips only test', () => {
    expect(changeClassSkips(PipelineStep.test, ChangeClass.docs)).toBe(true);
    expect(changeClassSkips(PipelineStep.review, ChangeClass.docs)).toBe(false);
    expect(changeClassSkips(PipelineStep.pr, ChangeClass.docs)).toBe(false);
  });

  it('code skips nothing', () => {
    for (const step of allSteps) {
      expect(changeClassSkips(step, ChangeClass.code)).toBe(false);
    }
  });

  it('null and undefined skip nothing', () => {
    for (const step of allSteps) {
      expect(changeClassSkips(step, null)).toBe(false);
      expect(changeClassSkips(step, undefined)).toBe(false);
    }
  });

  it('never skips non-verification steps', () => {
    for (const changeClass of [
      ChangeClass.none,
      ChangeClass.docs,
      ChangeClass.code,
    ]) {
      expect(changeClassSkips(PipelineStep.refine, changeClass)).toBe(false);
      expect(changeClassSkips(PipelineStep.resolve, changeClass)).toBe(false);
      expect(changeClassSkips(PipelineStep.report, changeClass)).toBe(false);
    }
  });
});