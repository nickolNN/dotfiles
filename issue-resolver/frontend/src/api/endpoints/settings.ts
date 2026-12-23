import type {
  ChildModels,
  ChildThinkingLevels,
  StepModelDefaults,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import { API_BASE, requestJsonOrNull, requestVoid } from './http';

export async function getHostname(): Promise<string> {
  const data = await requestJsonOrNull<{ hostname?: string }>(
    `${API_BASE}/settings/hostname`,
  );
  return data?.hostname ?? '';
}

export function setHostname(hostname: string): Promise<void> {
  return requestVoid(`${API_BASE}/settings/hostname`, {
    method: 'PUT',
    json: { hostname },
  });
}

export async function getStepModelDefaults(): Promise<StepModelDefaults> {
  const data = await requestJsonOrNull<{
    step_models?: StepModels;
    step_thinking_levels?: StepThinkingLevels;
    child_models?: ChildModels;
    child_thinking_levels?: ChildThinkingLevels;
  }>(`${API_BASE}/settings/step-models`);
  return {
    stepModels: data?.step_models ?? {},
    stepThinkingLevels: data?.step_thinking_levels ?? {},
    childModels: data?.child_models ?? {},
    childThinkingLevels: data?.child_thinking_levels ?? {},
  };
}

export function setStepModelDefaults(
  defaults: StepModelDefaults,
): Promise<void> {
  return requestVoid(`${API_BASE}/settings/step-models`, {
    method: 'PUT',
    json: {
      step_models: defaults.stepModels,
      step_thinking_levels: defaults.stepThinkingLevels,
      child_models: defaults.childModels,
      child_thinking_levels: defaults.childThinkingLevels,
    },
  });
}
