import type { ThinkingLevel } from '../status';

export type ModelInput = 'text' | 'image';

export interface ModelDescriptor {
  id: string;
  provider?: string;
  name?: string;
  contextWindow?: number;
  input?: ModelInput[];
  thinkingLevels?: ThinkingLevel[];
}

export function modelHasVision(model: ModelDescriptor): boolean {
  return model.input?.includes('image') ?? false;
}