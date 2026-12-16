import { PipelineStep } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import {
  refinePipelineAwareness,
  resolveDownstreamAwareness,
  workerDownstreamAwareness,
} from '../src/workflow/prompts/downstream';

const WITH_TEST = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
  PipelineStep.test,
  PipelineStep.pr,
];
const WITHOUT_TEST = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
  PipelineStep.pr,
];

const text = (lines: string[]): string => lines.join('\n');

describe('граница верификации зависит от наличия шага test', () => {
  it('resolve с test в топологии — только затронутое, без полного suite', () => {
    const block = text(resolveDownstreamAwareness(WITH_TEST));
    expect(block).toContain('ONLY what you touched');
    expect(block).toContain('Do NOT run the full suite');
    expect(block).not.toContain('FULL test suite');
  });

  it('resolve без test — полный suite и финальный гейт', () => {
    const block = text(resolveDownstreamAwareness(WITHOUT_TEST));
    expect(block).toContain('FULL test suite');
    expect(block).toContain('FINAL gate');
  });

  it('resolve без топологии — полный suite', () => {
    expect(text(resolveDownstreamAwareness(undefined))).toContain(
      'FULL test suite',
    );
  });

  it('воркер с test — только свои файлы', () => {
    const block = text(workerDownstreamAwareness(WITH_TEST));
    expect(block).toContain('No full suite');
    expect(block).not.toContain('full suite included');
  });

  it('воркер без test — полный suite', () => {
    expect(text(workerDownstreamAwareness(WITHOUT_TEST))).toContain(
      'full suite included',
    );
  });

  it('refine с test — не запекать full suite в план и criteria', () => {
    const block = text(refinePipelineAwareness(WITH_TEST));
    expect(block).toContain('plan defect');
    expect(block).not.toContain('plan the FULL test suite');
  });

  it('refine без test — планировать полный suite', () => {
    expect(text(refinePipelineAwareness(WITHOUT_TEST))).toContain(
      'FULL test suite',
    );
  });

  it('refine всегда запрещает назначать шагу push', () => {
    for (const steps of [WITH_TEST, WITHOUT_TEST]) {
      expect(text(refinePipelineAwareness(steps))).toContain(
        'push is rejected',
      );
    }
  });

  it('review без test не включает полный suite у resolve', () => {
    const block = text(
      resolveDownstreamAwareness([PipelineStep.refine, PipelineStep.resolve, PipelineStep.review]),
    );
    expect(block).toContain('FULL test suite');
    expect(block).toContain('Review');
  });
});
