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
  ChildModels,
  ChildThinkingLevels,
  ModelDescriptor,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import Settings from './Settings';

const models: ModelDescriptor[] = [
  {
    id: 'vision-model',
    name: 'Vision',
    provider: 'provider1',
    input: ['text', 'image'],
  },
  {
    id: 'text-model',
    name: 'Text',
    provider: 'provider1',
    input: ['text'],
  },
  { id: 'legacy-model', name: 'Legacy', provider: 'provider1' },
];

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as Response;
}

interface SavedDefaults {
  stepModels?: StepModels;
  stepThinkingLevels?: StepThinkingLevels;
  childModels?: ChildModels;
  childThinkingLevels?: ChildThinkingLevels;
}

function stubApi(saved: SavedDefaults = {}) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/settings/hostname')) {
      return Promise.resolve(jsonResponse({ hostname: '' }));
    }
    if (url.endsWith('/models')) {
      return Promise.resolve(jsonResponse(models));
    }
    if (url.endsWith('/settings/step-models') && method === 'PUT') {
      return Promise.resolve(jsonResponse(JSON.parse(String(init?.body))));
    }
    if (url.endsWith('/settings/step-models')) {
      return Promise.resolve(
        jsonResponse({
          step_models: saved.stepModels ?? {},
          step_thinking_levels: saved.stepThinkingLevels ?? {},
          child_models: saved.childModels ?? {},
          child_thinking_levels: saved.childThinkingLevels ?? {},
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

function childSelect(child: string) {
  return screen.getByTestId(`settings-child-model-${child}`) as HTMLSelectElement;
}

function childThinkingSelect(child: string) {
  return screen.getByTestId(
    `settings-child-thinking-${child}`,
  ) as HTMLSelectElement;
}

function putCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(
    ([url, init]) =>
      String(url).endsWith('/settings/step-models') &&
      (init as RequestInit | undefined)?.method === 'PUT',
  );
}

function putBody(fetchMock: ReturnType<typeof vi.fn>) {
  const puts = putCalls(fetchMock);
  expect(puts.length).toBeGreaterThan(0);
  const put = puts[puts.length - 1];
  return JSON.parse(String((put as [string, RequestInit])[1].body));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Settings — модели детей по умолчанию', () => {
  it('сохранённые значения предзаполняют селекты детей; пустой слот наследует', async () => {
    stubApi({
      childModels: {
        viewer: 'provider1/vision-model',
        worker: 'provider1/text-model',
      },
      childThinkingLevels: { viewer: 'high' },
    });
    renderSettings();

    await waitFor(() => {
      expect(childSelect('viewer')).toHaveValue('provider1/vision-model');
    });
    expect(childSelect('worker')).toHaveValue('provider1/text-model');
    expect(childSelect('recon')).toHaveValue('');
    expect(childThinkingSelect('viewer')).toHaveValue('high');
    expect(childThinkingSelect('worker')).toHaveValue('');
    expect(
      within(childSelect('recon')).getAllByRole('option')[0].textContent,
    ).toBe('Наследует модель шага');
  });

  it('сохранение детей отправляет все четыре карты, включая модели шагов', async () => {
    const fetchMock = stubApi({
      stepModels: { resolve: 'provider1/text-model' },
      stepThinkingLevels: { resolve: 'high' },
      childModels: { worker: 'provider1/legacy-model' },
    });
    renderSettings();
    await waitFor(() => {
      expect(childSelect('worker')).toHaveValue('provider1/legacy-model');
    });

    fireEvent.change(childSelect('worker'), {
      target: { value: 'provider1/text-model' },
    });
    fireEvent.change(childThinkingSelect('worker'), {
      target: { value: 'low' },
    });
    fireEvent.click(screen.getByTestId('settings-child-models-save'));

    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: { resolve: 'provider1/text-model' },
        step_thinking_levels: { resolve: 'high' },
        child_models: { worker: 'provider1/text-model' },
        child_thinking_levels: { worker: 'low' },
      });
    });
    expect(screen.getByTestId('settings-child-models-saved')).toBeInTheDocument();
  });

  it('сохранение шагов сохраняет и карты детей', async () => {
    const fetchMock = stubApi({
      childModels: { viewer: 'provider1/vision-model' },
      childThinkingLevels: { viewer: 'high' },
    });
    renderSettings();
    await waitFor(() => {
      expect(childSelect('viewer')).toHaveValue('provider1/vision-model');
    });

    fireEvent.change(
      screen.getByTestId('settings-step-model-resolve') as HTMLSelectElement,
      { target: { value: 'provider1/text-model' } },
    );
    fireEvent.click(screen.getByTestId('settings-step-models-save'));

    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: { resolve: 'provider1/text-model' },
        step_thinking_levels: {},
        child_models: { viewer: 'provider1/vision-model' },
        child_thinking_levels: { viewer: 'high' },
      });
    });
  });

  it('у viewer модели без vision отключены и помечены', async () => {
    stubApi();
    renderSettings();
    await waitFor(() => {
      expect(childSelect('viewer')).toBeEnabled();
    });

    const options = within(childSelect('viewer')).getAllByRole('option');
    const byValue = new Map(
      options.map((option) => [(option as HTMLOptionElement).value, option]),
    );
    expect(byValue.get('provider1/vision-model')).toBeEnabled();
    expect(byValue.get('provider1/text-model')).toBeDisabled();
    expect(byValue.get('provider1/text-model')?.textContent).toBe(
      'Text — нет vision',
    );
    expect(byValue.get('provider1/legacy-model')).toBeDisabled();
    expect(byValue.get('provider1/legacy-model')?.textContent).toBe(
      'Legacy — нет vision',
    );

    const workerOptions = within(childSelect('worker')).getAllByRole('option');
    for (const option of workerOptions.slice(1)) {
      expect(option).toBeEnabled();
      expect(option.textContent).not.toContain('нет vision');
    }
  });

  it('сохранённый viewer без vision блокирует сохранение до выбора vision-модели', async () => {
    const fetchMock = stubApi({
      childModels: { viewer: 'provider1/text-model' },
    });
    renderSettings();
    await waitFor(() => {
      expect(childSelect('viewer')).toHaveValue('provider1/text-model');
    });

    expect(
      screen.getByTestId('settings-child-viewer-vision-error'),
    ).toBeInTheDocument();
    const save = screen.getByTestId('settings-child-models-save');
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(putCalls(fetchMock)).toHaveLength(0);

    fireEvent.change(childSelect('viewer'), {
      target: { value: 'provider1/vision-model' },
    });
    expect(
      screen.queryByTestId('settings-child-viewer-vision-error'),
    ).not.toBeInTheDocument();
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => {
      expect(putBody(fetchMock)).toEqual({
        step_models: {},
        step_thinking_levels: {},
        child_models: { viewer: 'provider1/vision-model' },
        child_thinking_levels: {},
      });
    });
  });
});