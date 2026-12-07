import { describe, expect, it } from 'vitest';
import { isSessionEvent, parseSessionEvent } from './guards';

const ANSWER_EVENT: Record<string, unknown> = {
  type: 'answer_model',
  model: 'claude-sonnet-4-5',
  responseModel: 'claude-sonnet-4-5',
  thinkingLevel: 'high',
  providerThinkingLevel: 'medium',
};

describe('sse/guards — answer_model', () => {
  it('принимает строки и null в каждом из четырёх полей', () => {
    expect(isSessionEvent(ANSWER_EVENT)).toBe(true);

    const allNull: Record<string, unknown> = {
      type: 'answer_model',
      model: null,
      responseModel: null,
      thinkingLevel: null,
      providerThinkingLevel: null,
    };
    expect(isSessionEvent(allNull)).toBe(true);
    expect(parseSessionEvent(allNull)).toEqual(allNull);
  });

  it('отклоняет событие с отсутствующим полем', () => {
    const { thinkingLevel: omittedLevel, ...withoutLevel } = ANSWER_EVENT;
    expect(omittedLevel).toBe('high');
    expect(isSessionEvent(withoutLevel)).toBe(false);
    expect(parseSessionEvent(withoutLevel)).toBeNull();
  });

  it('отклоняет нестроковое значение, в том числе вместо null', () => {
    expect(isSessionEvent({ ...ANSWER_EVENT, model: 42 })).toBe(false);
    expect(
      isSessionEvent({ ...ANSWER_EVENT, providerThinkingLevel: false }),
    ).toBe(false);
  });
});

const RETRY_START_EVENT: Record<string, unknown> = {
  type: 'retry_start',
  kind: 'summarization',
  attempt: 1,
  maxAttempts: 3,
  delayMs: 500,
  errorMessage: 'terminated',
  source: 'compaction',
  reason: 'threshold',
};

describe('sse/guards — происхождение retry_start', () => {
  it('известные source и reason проходят без изменений', () => {
    expect(isSessionEvent({ ...RETRY_START_EVENT })).toBe(true);
    expect(parseSessionEvent({ ...RETRY_START_EVENT })).toEqual(
      RETRY_START_EVENT,
    );
  });

  it('ветка branchSummary без reason проходит с null вместо reason', () => {
    const event: Record<string, unknown> = {
      ...RETRY_START_EVENT,
      source: 'branchSummary',
      reason: null,
    };
    expect(isSessionEvent(event)).toBe(true);
    expect(event.reason).toBeNull();
  });

  it('неизвестный source сужается в null, событие остаётся', () => {
    const event: Record<string, unknown> = {
      ...RETRY_START_EVENT,
      source: 'branchImport',
    };
    expect(isSessionEvent(event)).toBe(true);
    expect(event.source).toBeNull();
    expect(event.reason).toBe('threshold');
  });

  it('неизвестный reason сужается в null, source остаётся', () => {
    const event: Record<string, unknown> = {
      ...RETRY_START_EVENT,
      reason: 'nightly',
    };
    expect(parseSessionEvent(event)).not.toBeNull();
    expect(event.reason).toBeNull();
    expect(event.source).toBe('compaction');
  });

  it('нечисловое значение поля источника отклоняет событие', () => {
    expect(isSessionEvent({ ...RETRY_START_EVENT, source: 42 })).toBe(false);
    expect(isSessionEvent({ ...RETRY_START_EVENT, reason: {} })).toBe(false);
  });

  it('отсутствующее поле источника отклоняет событие', () => {
    const { source: omittedSource, ...withoutSource } = {
      ...RETRY_START_EVENT,
      source: 'compaction',
    };
    expect(omittedSource).toBe('compaction');
    expect(isSessionEvent(withoutSource)).toBe(false);
  });

  it('структурно неверное событие отклоняется при верном источнике', () => {
    const badKind: Record<string, unknown> = {
      ...RETRY_START_EVENT,
      kind: 'manual',
    };
    const badAttempt: Record<string, unknown> = {
      ...RETRY_START_EVENT,
      attempt: 'один',
    };
    expect(isSessionEvent(badKind)).toBe(false);
    expect(isSessionEvent(badAttempt)).toBe(false);
  });
});