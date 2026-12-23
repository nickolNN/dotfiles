import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type {
  ModelDescriptor,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import Settings from './Settings';

const models: ModelDescriptor[] = [
  {
    id: 'qwen4-max',
    name: 'Qwen Max',
    provider: 'provider1',
    thinkingLevels: ['off', 'high'],
  },
  {
    id: 'qwen3.8-flash',
    name: 'Qwen Flash',
    provider: 'provider1',
    thinkingLevels: ['off', 'low'],
  },
  { id: 'other-model', name: 'Other', provider: 'provider1' },
];

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as Response;
}

function stubApi(
  saved: StepModels = {},
  savedThinking: StepThinkingLevels = {},
  catalog: ModelDescriptor[] = models,
) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/settings/hostname')) {
      return Promise.resolve(jsonResponse({ hostname: '' }));
    }
    if (url.endsWith('/models')) {
      return Promise.resolve(jsonResponse(catalog));
    }
    if (url.endsWith('/settings/step-models') && method === 'PUT') {
      return Promise.resolve(jsonResponse(JSON.parse(String(init?.body))));
    }
    if (url.endsWith('/settings/step-models')) {
      return Promise.resolve(
        jsonResponse({
          step_models: saved,
          step_thinking_levels: savedThinking,
        }),
      );
    }
    return Promise.resolve(jsonResponse({}));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderSettings() {
  return render(<Settings hostname="" onHostnameChange={() => {}} />);
}

function stepSelect(step: string) {
  return screen.getByTestId(`settings-step-model-${step}`) as HTMLSelectElement;
}

function thinkingSelect(step: string) {
  return screen.getByTestId(
    `settings-step-thinking-${step}`,
  ) as HTMLSelectElement;
}

function putBody(fetchMock: ReturnType<typeof vi.fn>) {
  const puts = fetchMock.mock.calls.filter(
    ([url, init]) =>
      String(url).endsWith('/settings/step-models') &&
      (init as RequestInit | undefined)?.method === 'PUT',
  );
  expect(puts.length).toBeGreaterThan(0);
  const put = puts[puts.length - 1];
  return JSON.parse(String((put as [string, RequestInit])[1].body));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Settings — модели шагов по умолчанию', () => {
  it('сохранённые значения предзаполняют селекты моделей и thinking', async () => {
    stubApi(
      {
        resolve: 'provider1/qwen4-max',
        manager: 'provider1/other-model',
        devops: 'provider1/qwen3.8-flash',
      },
      { resolve: 'high', devops: 'low' },
    );
    renderSettings();

    await waitFor(() => {
      expect(stepSelect('resolve')).toHaveValue('provider1/qwen4-max');
    });
    expect(stepSelect('manager')).toHaveValue('provider1/other-model');
    expect(stepSelect('devops')).toHaveValue('provider1/qwen3.8-flash');
    expect(stepSelect('refine')).toHaveValue('');
    expect(thinkingSelect('resolve')).toHaveValue('high');
    expect(thinkingSelect('manager')).toHaveValue('');
    expect(thinkingSelect('devops')).toHaveValue('low');
  });

  it('ручная правка селекта меняет только этот шаг в PUT', async () => {
    const fetchMock = stubApi();
    renderSettings();
    await waitFor(() => {
      expect(stepSelect('resolve')).toBeEnabled();
    });

    fireEvent.change(stepSelect('resolve'), {
      target: { value: 'provider1/other-model' },
    });
    fireEvent.click(screen.getByTestId('settings-step-models-save'));

    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: { resolve: 'provider1/other-model' },
        step_thinking_levels: {},
        child_models: {},
        child_thinking_levels: {},
      });
    });
  });

  it('ручная правка devops меняет только этот шаг в PUT', async () => {
    const fetchMock = stubApi();
    renderSettings();
    await waitFor(() => {
      expect(stepSelect('devops')).toBeEnabled();
    });

    fireEvent.change(stepSelect('devops'), {
      target: { value: 'provider1/other-model' },
    });
    fireEvent.click(screen.getByTestId('settings-step-models-save'));

    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: { devops: 'provider1/other-model' },
        step_thinking_levels: {},
        child_models: {},
        child_thinking_levels: {},
      });
    });
  });

  it('thinking выключен без модели; с моделью — полный список уровней pi', async () => {
    stubApi();
    renderSettings();
    await waitFor(() => {
      expect(stepSelect('resolve')).toBeEnabled();
    });

    expect(thinkingSelect('resolve')).toBeDisabled();

    fireEvent.change(stepSelect('resolve'), {
      target: { value: 'provider1/qwen4-max' },
    });
    expect(thinkingSelect('resolve')).toBeEnabled();
    expect(
      within(thinkingSelect('resolve'))
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['По умолчанию', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('выбранный thinking уходит в PUT и сохраняется при смене модели', async () => {
    const fetchMock = stubApi();
    renderSettings();
    await waitFor(() => {
      expect(stepSelect('resolve')).toBeEnabled();
    });

    fireEvent.change(stepSelect('resolve'), {
      target: { value: 'provider1/qwen4-max' },
    });
    fireEvent.change(thinkingSelect('resolve'), {
      target: { value: 'high' },
    });
    fireEvent.click(screen.getByTestId('settings-step-models-save'));
    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: { resolve: 'provider1/qwen4-max' },
        step_thinking_levels: { resolve: 'high' },
        child_models: {},
        child_thinking_levels: {},
      });
    });

    fireEvent.change(stepSelect('resolve'), {
      target: { value: 'provider1/qwen3.8-flash' },
    });
    expect(thinkingSelect('resolve')).toHaveValue('high');
    fireEvent.click(screen.getByTestId('settings-step-models-save'));
    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: { resolve: 'provider1/qwen3.8-flash' },
        step_thinking_levels: { resolve: 'high' },
        child_models: {},
        child_thinking_levels: {},
      });
    });
  });
});