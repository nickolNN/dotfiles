import type {
  ModelDescriptor,
  PipelineStep,
  StepModelDefaults,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import type { ModelSource } from '../models/source';
import { getSetting } from '../repositories/settings.repo';
import { stepModelDefaultsSchema, stepModelsSchema } from '../validation';

export const DEFAULT_STEP_MODELS_KEY = 'default_step_models';

export function readStepModelDefaults(db: Db): StepModelDefaults {
  const raw = getSetting(db, DEFAULT_STEP_MODELS_KEY);
  if (!raw) {
    return { stepModels: {}, stepThinkingLevels: {}, childModels: {}, childThinkingLevels: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { stepModels: {}, stepThinkingLevels: {}, childModels: {}, childThinkingLevels: {} };
  }
  const stored = stepModelDefaultsSchema.safeParse(parsed);
  if (stored.success) {
    return {
      stepModels: stored.data.stepModels,
      stepThinkingLevels: stored.data.stepThinkingLevels ?? {},
      childModels: stored.data.childModels ?? {},
      childThinkingLevels: stored.data.childThinkingLevels ?? {},
    };
  }
  const legacy = stepModelsSchema.safeParse(parsed);
  if (legacy.success) {
    return {
      stepModels: legacy.data,
      stepThinkingLevels: {},
      childModels: {},
      childThinkingLevels: {},
    };
  }
  return { stepModels: {}, stepThinkingLevels: {}, childModels: {}, childThinkingLevels: {} };
}

function inCatalog(catalog: ModelDescriptor[], id: string): boolean {
  return catalog.some((m) => `${m.provider}/${m.id}` === id);
}

export async function resolveStepModels(
  explicit: StepModels | undefined,
  source: ModelSource | undefined,
  preset: StepModels = {},
): Promise<StepModels> {
  const merged: StepModels = { ...explicit };
  let catalog: ModelDescriptor[] = [];
  try {
    catalog = (await source?.list()) ?? [];
  } catch {
    catalog = [];
  }
  for (const step of Object.keys(preset) as PipelineStep[]) {
    const model = preset[step];
    if (!model || merged[step]) continue;
    if (inCatalog(catalog, model)) merged[step] = model;
  }
  return merged;
}

export function resolveStepThinkingLevels(
  explicit: StepThinkingLevels | undefined,
  preset: StepThinkingLevels,
  resolvedModels: StepModels,
): StepThinkingLevels {
  const merged: StepThinkingLevels = { ...explicit };
  for (const step of Object.keys(preset) as PipelineStep[]) {
    const level = preset[step];
    if (!level || merged[step] || !resolvedModels[step]) continue;
    merged[step] = level;
  }
  return merged;
}