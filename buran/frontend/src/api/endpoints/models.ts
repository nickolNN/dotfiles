import type { ModelDescriptor } from '@buran/shared';
import { API_BASE, requestJson } from './http';

export function getModels(): Promise<ModelDescriptor[]> {
  return requestJson<ModelDescriptor[]>(`${API_BASE}/models`);
}