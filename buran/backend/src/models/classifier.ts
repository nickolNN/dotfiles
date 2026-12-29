import { homedir } from 'node:os';
import path from 'node:path';

import { readJsonFile } from '../util/json-file';
import { asRecord } from '../util/records';

export interface ClassifierTarget {
  baseUrl: string;
  apiKey: string;
  modelId: string;
}

export interface ChoiceQuestion {
  instructions: string;
  criteria: Record<string, string>;
}

export interface ChoiceAnswer {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ClassifyOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function modelsFileCandidates(env: NodeJS.ProcessEnv): string[] {
  return env.PI_MODELS_PATH
    ? [env.PI_MODELS_PATH]
    : [
        path.join(homedir(), '.pi', 'agent', 'models.json'),
        path.join(homedir(), '.config', 'pi', 'models.json'),
      ];
}

export function classifierTargetFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ClassifierTarget | null {
  for (const file of modelsFileCandidates(env)) {
    if (!file) continue;
    const parsed = readJsonFile(file, asRecord);
    if (!parsed) continue;
    const providers = asRecord(parsed.providers);
    if (!providers) continue;
    for (const provider of Object.values(providers)) {
      const record = asRecord(provider);
      if (!record) continue;
      const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl : null;
      const apiKey = typeof record.apiKey === 'string' ? record.apiKey : null;
      if (!baseUrl || !apiKey) continue;
      const models = Array.isArray(record.models) ? record.models : [];
      for (const m of models) {
        const model = asRecord(m);
        if (!model) continue;
        if (model.type !== 'classifier') continue;
        if (model.api !== 'typesafe-system-one') continue;
        if (typeof model.id !== 'string') continue;
        return { baseUrl, apiKey, modelId: model.id };
      }
    }
  }
  return null;
}

export async function classifyChoice(
  target: ClassifierTarget,
  state: Record<string, unknown>,
  question: ChoiceQuestion,
  options: ClassifyOptions = {},
): Promise<ChoiceAnswer | null> {
  const doFetch = options.fetchImpl ?? fetch;
  const url = `${target.baseUrl.replace(/\/+$/u, '')}/systemone`;
  const body = {
    model: target.modelId,
    state,
    questions: {
      answer: {
        type: 'choice',
        instructions: question.instructions,
        criteria: question.criteria,
      },
    },
  };
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = asRecord(await response.json());
    const answers = asRecord(payload?.answers);
    const answer = asRecord(answers?.answer);
    if (!answer || answer.type !== 'choice') return null;
    if (typeof answer.choice !== 'string') return null;
    const confidence =
      typeof answer.confidence === 'number' ? answer.confidence : 0;
    const probabilities = asRecord(answer.probabilities) ?? {};
    const numeric: Record<string, number> = {};
    for (const [key, value] of Object.entries(probabilities)) {
      if (typeof value === 'number') numeric[key] = value;
    }
    return { choice: answer.choice, confidence, probabilities: numeric };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}