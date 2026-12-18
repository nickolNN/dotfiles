import type {
  ModelDescriptor,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import { PipelineStep } from '@issue-resolver/shared';
import ModelThinkingSelect, { fullModelId } from '../ModelThinkingSelect';
import { thinkingLevelsFor } from '../../constants/thinking-levels';
import { inputClass } from '../formStyles';

interface ManagerModelFieldProps {
  models: ModelDescriptor[];
  modelsLoading: boolean;
  stepModels: StepModels;
  stepThinkingLevels: StepThinkingLevels;
  onChangeModel: (step: PipelineStep, value: string) => void;
  onChangeThinking: (step: PipelineStep, value: string) => void;
}

export default function ManagerModelField({
  models,
  modelsLoading,
  stepModels,
  stepThinkingLevels,
  onChangeModel,
  onChangeThinking,
}: ManagerModelFieldProps) {
  return (
    <fieldset data-testid="manager-section">
      <legend className="mb-2 text-sm font-medium text-[#00FF41]/80">
        Менеджер задачи
      </legend>
      <ModelThinkingSelect
        models={models}
        thinkingLevels={thinkingLevelsFor(
          models.find((model) => fullModelId(model) === stepModels.manager),
        )}
        modelValue={stepModels.manager ?? ''}
        thinkingValue={stepThinkingLevels.manager ?? ''}
        disabled={modelsLoading}
        thinkingDisabled={!stepModels.manager}
        modelLabel="Модель менеджера"
        thinkingLabel="Thinking effort менеджера"
        modelTestId="manager-model-input"
        thinkingTestId="manager-thinking-input"
        modelAriaLabel="Модель менеджера задачи"
        thinkingAriaLabel="Thinking effort менеджера задачи"
        modelSelectClassName={`${inputClass} sm:w-64`}
        thinkingSelectClassName={`${inputClass} sm:w-64`}
        onModelChange={(value) => onChangeModel(PipelineStep.manager, value)}
        onThinkingChange={(value) => onChangeThinking(PipelineStep.manager, value)}
      />
    </fieldset>
  );
}
