import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyChoice,
  classifierTargetFromEnv,
} from '../src/models/classifier';

const TARGET = {
  baseUrl: 'https://gw.example/v1',
  apiKey: 'secret',
  modelId: 'decision-model',
};
const QUESTION = {
  instructions: 'classify',
  criteria: { none: 'n', docs: 'd', code: 'c' },
};

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

describe('classifyChoice', () => {
  it('posts a choice question to /systemone and parses the answer', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({
        answers: {
          answer: {
            type: 'choice',
            choice: 'code',
            confidence: 0.9,
            probabilities: { code: 0.9, docs: 0.1 },
          },
        },
      }),
    );
    const answer = await classifyChoice(
      TARGET,
      { diff: 'x' },
      QUESTION,
      { fetchImpl },
    );
    expect(answer).toEqual({
      choice: 'code',
      confidence: 0.9,
      probabilities: { code: 0.9, docs: 0.1 },
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://gw.example/v1/systemone');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret',
    );
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('decision-model');
    expect(body.state).toEqual({ diff: 'x' });
    expect(body.questions.answer.type).toBe('choice');
    expect(body.questions.answer.criteria.code).toBe('c');
  });

  it('returns null on a non-ok response', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, false));
    expect(
      await classifyChoice(TARGET, {}, QUESTION, { fetchImpl }),
    ).toBeNull();
  });

  it('returns null when fetch throws (graceful degradation)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    expect(
      await classifyChoice(TARGET, {}, QUESTION, { fetchImpl }),
    ).toBeNull();
  });

  it('returns null on a malformed answer', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ answers: { answer: { type: 'noul', noul: 0.9 } } }),
    );
    expect(
      await classifyChoice(TARGET, {}, QUESTION, { fetchImpl }),
    ).toBeNull();
  });
});

describe('classifierTargetFromEnv', () => {
  it('returns null when the models file is absent', () => {
    expect(
      classifierTargetFromEnv({ PI_MODELS_PATH: '/nonexistent/models.json' }),
    ).toBeNull();
  });

  it('finds the typesafe classifier entry with provider credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'classifier-'));
    const file = join(dir, 'models.json');
    await writeFile(
      file,
      JSON.stringify({
        providers: {
          provider1: {
            baseUrl: 'https://gw.example/v1',
            apiKey: 'secret',
            models: [
              { id: 'chat-model', api: 'openai-completions' },
              {
                id: 'decision-model',
                type: 'classifier',
                api: 'typesafe-system-one',
              },
            ],
          },
        },
      }),
    );
    expect(classifierTargetFromEnv({ PI_MODELS_PATH: file })).toEqual({
      baseUrl: 'https://gw.example/v1',
      apiKey: 'secret',
      modelId: 'decision-model',
    });
    await rm(dir, { recursive: true, force: true });
  });

  it('returns null when no classifier entry exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'classifier-'));
    const file = join(dir, 'models.json');
    await writeFile(
      file,
      JSON.stringify({
        providers: {
          provider1: {
            baseUrl: 'https://gw.example/v1',
            apiKey: 'secret',
            models: [{ id: 'chat-model', api: 'openai-completions' }],
          },
        },
      }),
    );
    expect(classifierTargetFromEnv({ PI_MODELS_PATH: file })).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });
});