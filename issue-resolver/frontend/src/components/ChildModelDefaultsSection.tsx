import { useEffect, useState } from 'react';
import {
  CHILD_AGENT_NAMES,
  ChildAgentName,
  childRequiresVision,
  modelHasVision,
} from '@issue-resolver/shared';
import type {
  ChildModels,
  ChildThinkingLevels,
  ModelDescriptor,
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

const CHILD_LABELS: Record<ChildAgentName, string> = {
  [ChildAgentName.viewer]: 'Просмотр изображений',
  [ChildAgentName.recon]: 'Разведка',
  [ChildAgentName.worker]: 'Исполнитель',
  [ChildAgentName.standards]: 'Ревью: стандарты',
  [ChildAgentName.spec]: 'Ревью: спецификация',
};

export default function ChildModelDefaultsSection() {
  const { models, modelsLoading } = useModels();
  const defaultsQuery = useStepModelDefaults();
  const saveMutation = useSaveStepModelDefaults();

  const [draft, setDraft] = useState<ChildModels>({});
  const [thinkingDraft, setThinkingDraft] = useState<ChildThinkingLevels>({});
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const savedDefaults = defaultsQuery.data;
  useEffect(() => {
    if (savedDefaults) {
      setDraft(savedDefaults.childModels);
      setThinkingDraft(savedDefaults.childThinkingLevels);
    }
  }, [savedDefaults]);

  function modelFor(id: string | undefined): ModelDescriptor | undefined {
    return models.find((model) => fullModelId(model) === id);
  }

  const viewerId = draft[ChildAgentName.viewer];
  const viewerModel = modelFor(viewerId);
  const viewerVisionInvalid =
    Boolean(viewerId) &&
    !modelsLoading &&
    (!viewerModel || !modelHasVision(viewerModel));

  function updateChild(child: ChildAgentName, value: string) {
    setSaved(false);
    const next: ChildModels = { ...draft };
    if (value) {
      next[child] = value;
    } else {
      delete next[child];
    }
    setDraft(next);
  }

  function updateThinking(child: ChildAgentName, value: string) {
    setSaved(false);
    setThinkingDraft((current) => {
      const next: ChildThinkingLevels = { ...current };
      if (isThinkingLevel(value)) {
        next[child] = value;
      } else {
        delete next[child];
      }
      return next;
    });
  }

  function handleSave() {
    if (viewerVisionInvalid) {
      return;
    }
    setError(null);
    setSaved(false);
    saveMutation.mutate(
      {
        stepModels: savedDefaults?.stepModels ?? {},
        stepThinkingLevels: savedDefaults?.stepThinkingLevels ?? {},
        childModels: draft,
        childThinkingLevels: thinkingDraft,
      },
      {
        onSuccess: () => setSaved(true),
        onError: (err) => setError(messageOf(err, 'Не удалось сохранить')),
      },
    );
  }

  return (
    <section className="max-w-md">
      <h2 className="mb-2 text-sm font-semibold">Модели детей по умолчанию</h2>
      <div className="space-y-3">
        {CHILD_AGENT_NAMES.map((child) => (
          <div
            key={child}
            className="flex flex-col gap-1 text-sm text-[#00FF41]/70"
          >
            <span>{CHILD_LABELS[child]}</span>
            <ModelThinkingSelect
              models={models}
              thinkingLevels={thinkingLevelsFor(modelFor(draft[child]))}
              modelValue={draft[child] ?? ''}
              thinkingValue={thinkingDraft[child] ?? ''}
              disabled={modelsLoading}
              thinkingDisabled={!draft[child]}
              requireVision={childRequiresVision(child)}
              modelOptionValue={fullModelId}
              modelPlaceholder="Наследует модель шага"
              thinkingPlaceholder="Наследует уровень шага"
              modelTestId={`settings-child-model-${child}`}
              thinkingTestId={`settings-child-thinking-${child}`}
              modelAriaLabel={`Модель: ${CHILD_LABELS[child]}`}
              thinkingAriaLabel={`Thinking: ${CHILD_LABELS[child]}`}
              onModelChange={(value) => updateChild(child, value)}
              onThinkingChange={(value) => updateThinking(child, value)}
            />
          </div>
        ))}
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="settings-child-models-save"
            disabled={saveMutation.isPending || viewerVisionInvalid}
            className={btnOutline}
            onClick={handleSave}
          >
            Сохранить
          </button>
          {saved && (
            <span
              data-testid="settings-child-models-saved"
              role="status"
              className="text-sm text-[#00FF41]"
            >
              Сохранено
            </span>
          )}
          {viewerVisionInvalid && (
            <span
              data-testid="settings-child-viewer-vision-error"
              role="alert"
              className="text-sm text-[#FF3B3B]"
            >
              Для просмотра изображений нужна модель с vision
            </span>
          )}
          {error && (
            <span
              data-testid="settings-child-models-error"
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