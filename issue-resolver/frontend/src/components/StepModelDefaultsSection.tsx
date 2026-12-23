import { useEffect, useState } from 'react';
import { PipelineStep } from '@issue-resolver/shared';
import type {
  ModelDescriptor,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import {
  isThinkingLevel,
  thinkingLevelsFor,
} from '../constants/thinking-levels';
import { useModels } from '../hooks/useModels';
import {
  useSaveStepModelDefaults,
  useStepModelDefaults,
} from '../stores/queries';
import ModelThinkingSelect, { fullModelId } from './ModelThinkingSelect';
import { btnOutline } from './buttonStyles';
import { messageOf } from '../lib/errors';

const STEPS = [
  { value: PipelineStep.refine, label: 'Планирование' },
  { value: PipelineStep.resolve, label: 'Исполнение' },
  { value: PipelineStep.review, label: 'Код-ревью' },
  { value: PipelineStep.test, label: 'Тест' },
  { value: PipelineStep.pr, label: 'Merge Request' },
  { value: PipelineStep.devops, label: 'DevOps' },
  { value: PipelineStep.manager, label: 'Менеджер' },
] as const;

export default function StepModelDefaultsSection() {
  const { models, modelsLoading } = useModels();
  const defaultsQuery = useStepModelDefaults();
  const saveMutation = useSaveStepModelDefaults();

  const [draft, setDraft] = useState<StepModels>({});
  const [thinkingDraft, setThinkingDraft] = useState<StepThinkingLevels>({});
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const savedDefaults = defaultsQuery.data;
  useEffect(() => {
    if (savedDefaults) {
      setDraft(savedDefaults.stepModels);
      setThinkingDraft(savedDefaults.stepThinkingLevels);
    }
  }, [savedDefaults]);

  function modelFor(id: string | undefined): ModelDescriptor | undefined {
    return models.find((model) => fullModelId(model) === id);
  }

  function updateStep(step: PipelineStep, value: string) {
    setSaved(false);
    const next: StepModels = { ...draft };
    if (value) {
      next[step] = value;
    } else {
      delete next[step];
    }
    setDraft(next);
  }

  function updateThinking(step: PipelineStep, value: string) {
    setSaved(false);
    setThinkingDraft((current) => {
      const next: StepThinkingLevels = { ...current };
      if (isThinkingLevel(value)) {
        next[step] = value;
      } else {
        delete next[step];
      }
      return next;
    });
  }

  function handleSave() {
    setError(null);
    setSaved(false);
    saveMutation.mutate(
      {
        stepModels: draft,
        stepThinkingLevels: thinkingDraft,
        childModels: savedDefaults?.childModels ?? {},
        childThinkingLevels: savedDefaults?.childThinkingLevels ?? {},
      },
      {
        onSuccess: () => setSaved(true),
        onError: (err) => setError(messageOf(err, 'Не удалось сохранить')),
      },
    );
  }

  return (
    <section className="max-w-md">
      <h2 className="mb-2 text-sm font-semibold">Модели шагов по умолчанию</h2>
      <div className="space-y-3">
        {STEPS.map((step) => (
          <div
            key={step.value}
            className="flex flex-col gap-1 text-sm text-[#00FF41]/70"
          >
            <span>{step.label}</span>
            <ModelThinkingSelect
              models={models}
              thinkingLevels={thinkingLevelsFor(modelFor(draft[step.value]))}
              modelValue={draft[step.value] ?? ''}
              thinkingValue={thinkingDraft[step.value] ?? ''}
              disabled={modelsLoading}
              thinkingDisabled={!draft[step.value]}
              modelOptionValue={fullModelId}
              modelTestId={`settings-step-model-${step.value}`}
              thinkingTestId={`settings-step-thinking-${step.value}`}
              modelAriaLabel={`Модель: ${step.label}`}
              thinkingAriaLabel={`Thinking: ${step.label}`}
              onModelChange={(value) => updateStep(step.value, value)}
              onThinkingChange={(value) => updateThinking(step.value, value)}
            />
          </div>
        ))}
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="settings-step-models-save"
            disabled={saveMutation.isPending}
            className={btnOutline}
            onClick={handleSave}
          >
            Сохранить
          </button>
          {saved && (
            <span
              data-testid="settings-step-models-saved"
              role="status"
              className="text-sm text-[#00FF41]"
            >
              Сохранено
            </span>
          )}
          {error && (
            <span
              data-testid="settings-step-models-error"
              role="alert"
              className="text-sm text-[#FF3B3B]"
            >
              {error}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}