import { ThinkingLevel } from '@issue-resolver/shared';
import type { ModelDescriptor } from '@issue-resolver/shared';

const THINKING_LEVELS = Object.values(ThinkingLevel);

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.some((level) => level === value);
}

export function thinkingLevelsFor(
  _model: ModelDescriptor | undefined,
): readonly ThinkingLevel[] {
  return THINKING_LEVELS;
}