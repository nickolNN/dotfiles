import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '@issue-resolver/shared';
import { buildApp } from '../src/app';
import { createDb } from '../src/db/client';
import { getSetting } from '../src/repositories/settings.repo';
import { DEFAULT_STEP_MODELS_KEY } from '../src/workflow/step-model-defaults';

const ENDPOINT = '/issue-resolver/api/v1/settings/step-models';

const openApps: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

function makeApp(catalog?: ModelDescriptor[]) {
  const db = createDb(':memory:');
  const app = buildApp(db, {
    local: true,
    modelSource: catalog ? { list: async () => catalog } : undefined,
  });
  openApps.push(app);
  return { db, app };
}

const STEP_MODELS = {
  refine: 'provider1/qwen4-max',
  resolve: 'provider1/qwen4-max',
  review: 'provider1/qwen4-max',
  test: 'provider1/qwen3.8-flash',
  pr: 'provider1/qwen3.8-flash',
  manager: 'provider1/qwen3.8-flash',
  devops: 'provider1/qwen3.8-flash',
};

const STEP_THINKING = {
  refine: 'high',
  resolve: 'high',
  review: 'high',
  test: 'low',
  pr: 'low',
  manager: 'low',
  devops: 'low',
};

const EMPTY_CHILD = { child_models: {}, child_thinking_levels: {} };

const VISION_MODEL: ModelDescriptor = {
  id: 'qwen3.8-flash',
  provider: 'provider1',
  input: ['text', 'image'],
};
const TEXT_MODEL: ModelDescriptor = {
  id: 'deepseek-v4.1-flash',
  provider: 'provider1',
  input: ['text'],
};

describe('GET/PUT /settings/step-models', () => {
  it('GET без сохранённого пресета отдаёт пустые карты', async () => {
    const { app } = makeApp();
    const response = await app.inject({ method: 'GET', url: ENDPOINT });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      step_models: {},
      step_thinking_levels: {},
      ...EMPTY_CHILD,
    });
  });

  it('PUT сохраняет модели и thinking, GET отдаёт их без изменений', async () => {
    const { db, app } = makeApp();

    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: STEP_MODELS,
        step_thinking_levels: STEP_THINKING,
      },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({
      step_models: STEP_MODELS,
      step_thinking_levels: STEP_THINKING,
      ...EMPTY_CHILD,
    });
    expect(JSON.parse(getSetting(db, DEFAULT_STEP_MODELS_KEY) ?? '')).toEqual({
      stepModels: STEP_MODELS,
      stepThinkingLevels: STEP_THINKING,
      childModels: {},
      childThinkingLevels: {},
    });

    const get = await app.inject({ method: 'GET', url: ENDPOINT });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({
      step_models: STEP_MODELS,
      step_thinking_levels: STEP_THINKING,
      ...EMPTY_CHILD,
    });
  });

  it('PUT без thinking-части сохраняет пустую thinking-карту', async () => {
    const { db, app } = makeApp();
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: { step_models: STEP_MODELS },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({
      step_models: STEP_MODELS,
      step_thinking_levels: {},
      ...EMPTY_CHILD,
    });
    expect(JSON.parse(getSetting(db, DEFAULT_STEP_MODELS_KEY) ?? '')).toEqual({
      stepModels: STEP_MODELS,
      stepThinkingLevels: {},
      childModels: {},
      childThinkingLevels: {},
    });
  });

  it('PUT пустых карт очищает пресет', async () => {
    const { app } = makeApp();
    await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: { resolve: 'provider1/qwen4-max' },
        step_thinking_levels: { resolve: 'high' },
      },
    });
    const cleared = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: { step_models: {}, step_thinking_levels: {} },
    });
    expect(cleared.statusCode).toBe(200);
    const get = await app.inject({ method: 'GET', url: ENDPOINT });
    expect(get.json()).toEqual({
      step_models: {},
      step_thinking_levels: {},
      ...EMPTY_CHILD,
    });
  });

  it('400: неизвестный шаг, не-строка, отсутствующее поле, неверный thinking', async () => {
    const { app } = makeApp();
    for (const payload of [
      { step_models: { bogus: 'x' } },
      { step_models: { refine: 5 } },
      {},
      { step_models: STEP_MODELS, step_thinking_levels: { resolve: 'bogus' } },
      { step_models: STEP_MODELS, step_thinking_levels: { bogus: 'high' } },
    ]) {
      const response = await app.inject({
        method: 'PUT',
        url: ENDPOINT,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('PUT сохраняет модели детей и thinking, GET отдаёт их', async () => {
    const { db, app } = makeApp([VISION_MODEL, TEXT_MODEL]);
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: {},
        child_models: {
          viewer: 'provider1/qwen3.8-flash',
          recon: 'provider1/deepseek-v4.1-flash',
        },
        child_thinking_levels: { viewer: 'low', recon: 'high' },
      },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({
      step_models: {},
      step_thinking_levels: {},
      child_models: {
        viewer: 'provider1/qwen3.8-flash',
        recon: 'provider1/deepseek-v4.1-flash',
      },
      child_thinking_levels: { viewer: 'low', recon: 'high' },
    });
    const stored = JSON.parse(getSetting(db, DEFAULT_STEP_MODELS_KEY) ?? '');
    expect(stored.childModels).toEqual({
      viewer: 'provider1/qwen3.8-flash',
      recon: 'provider1/deepseek-v4.1-flash',
    });
    expect(stored.childThinkingLevels).toEqual({ viewer: 'low', recon: 'high' });
  });

  it('400: viewer назначена text-only модель', async () => {
    const { app } = makeApp([VISION_MODEL, TEXT_MODEL]);
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: {},
        child_models: { viewer: 'provider1/deepseek-v4.1-flash' },
      },
    });
    expect(put.statusCode).toBe(400);
    expect(put.json().error).toContain('vision');
  });

  it('400: viewer назначена модель вне каталога', async () => {
    const { app } = makeApp([VISION_MODEL, TEXT_MODEL]);
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: {},
        child_models: { viewer: 'provider1/absent' },
      },
    });
    expect(put.statusCode).toBe(400);
  });

  it('viewer с vision-моделью проходит; text-only для не-vision роли допустим', async () => {
    const { app } = makeApp([VISION_MODEL, TEXT_MODEL]);
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: {},
        child_models: {
          viewer: 'provider1/qwen3.8-flash',
          worker: 'provider1/deepseek-v4.1-flash',
        },
      },
    });
    expect(put.statusCode).toBe(200);
  });

  it('400: неизвестный ребёнок в child_models', async () => {
    const { app } = makeApp();
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: { step_models: {}, child_models: { bogus: 'provider1/x' } },
    });
    expect(put.statusCode).toBe(400);
  });

  it('без каталога vision-валидация пропускается (graceful)', async () => {
    const { app } = makeApp();
    const put = await app.inject({
      method: 'PUT',
      url: ENDPOINT,
      payload: {
        step_models: {},
        child_models: { viewer: 'provider1/deepseek-v4.1-flash' },
      },
    });
    expect(put.statusCode).toBe(200);
  });
});