import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { PipelineStep } from '@issue-resolver/shared';
import type { StepModels, StepThinkingLevels } from '@issue-resolver/shared';
import { isThinkingLevel } from '../constants/thinking-levels';

interface UsePipelineStepsOptions {
  prAvailable?: boolean;
  initialSteps?: PipelineStep[];
  initialStepModels?: StepModels;
  presetStepModels?: StepModels;
  presetStepThinkingLevels?: StepThinkingLevels;
  initialStepThinkingLevels?: StepThinkingLevels;
  initialPrRepoIds?: Iterable<string>;
  defaultPrRepoIds?: ReadonlyArray<string>;
}

interface UsePipelineStepsResult {
  selectedSteps: PipelineStep[];
  stepModels: StepModels;
  stepThinkingLevels: StepThinkingLevels;
  chosenSteps: Set<PipelineStep>;
  prRepoIds: Set<string>;
  toggleStep: (step: PipelineStep) => void;
  updateStepModel: (step: PipelineStep, value: string) => void;
  updateStepThinkingLevel: (step: PipelineStep, value: string) => void;
  togglePrRepo: (repoId: string) => void;
  setSelectedSteps: Dispatch<SetStateAction<PipelineStep[]>>;
  setStepModels: Dispatch<SetStateAction<StepModels>>;
  setStepThinkingLevels: Dispatch<SetStateAction<StepThinkingLevels>>;
  setPrRepoIds: Dispatch<SetStateAction<Set<string>>>;
}

export function usePipelineSteps({
  prAvailable = true,
  initialSteps,
  initialStepModels,
  presetStepModels,
  presetStepThinkingLevels,
  initialStepThinkingLevels,
  initialPrRepoIds,
  defaultPrRepoIds,
}: UsePipelineStepsOptions): UsePipelineStepsResult {
  const [selectedSteps, setSelectedSteps] = useState<PipelineStep[]>(
    () => initialSteps ?? [],
  );
  const [stepModels, setStepModels] = useState<StepModels>(
    () => initialStepModels ?? {},
  );
  const [stepThinkingLevels, setStepThinkingLevels] =
    useState<StepThinkingLevels>(() => initialStepThinkingLevels ?? {});
  const [prRepoIds, setPrRepoIds] = useState<Set<string>>(
    () => new Set(initialPrRepoIds ?? []),
  );

  const presetApplied = useRef(false);
  useEffect(() => {
    if (presetApplied.current || !presetStepModels) return;
    presetApplied.current = true;
    setStepModels((current) => ({ ...presetStepModels, ...current }));
    if (presetStepThinkingLevels) {
      setStepThinkingLevels((current) => ({
        ...presetStepThinkingLevels,
        ...current,
      }));
    }
  }, [presetStepModels, presetStepThinkingLevels]);

  const toggleStep = useCallback(
    (step: PipelineStep) => {
      if (step === PipelineStep.pr && !prAvailable) return;

      const willEnable = !selectedSteps.includes(step);
      setSelectedSteps((current) =>
        current.includes(step)
          ? current.filter((value) => value !== step)
          : [...current, step],
      );

      if (step === PipelineStep.pr) {
        if (willEnable) {
          setPrRepoIds((current) =>
            current.size === 0 ? new Set(defaultPrRepoIds ?? []) : current,
          );
        } else {
          setPrRepoIds(new Set());
        }
      }
    },
    [defaultPrRepoIds, prAvailable, selectedSteps],
  );

  const updateStepModel = useCallback(
    (step: PipelineStep, value: string) => {
      setStepModels((current) => {
        const next: StepModels = { ...current };
        if (value) {
          next[step] = value;
        } else {
          delete next[step];
        }
        return next;
      });
    },
    [],
  );

  const updateStepThinkingLevel = useCallback(
    (step: PipelineStep, value: string) => {
      setStepThinkingLevels((current) => {
        const next: StepThinkingLevels = { ...current };
        if (isThinkingLevel(value)) {
          next[step] = value;
        } else {
          delete next[step];
        }
        return next;
      });
    },
    [],
  );

  const togglePrRepo = useCallback((repoId: string) => {
    setPrRepoIds((current) => {
      const next = new Set(current);
      if (next.has(repoId)) {
        next.delete(repoId);
      } else {
        next.add(repoId);
      }
      return next;
    });
  }, []);

  const chosenSteps = useMemo(
    () => new Set<PipelineStep>(selectedSteps),
    [selectedSteps],
  );

  return {
    selectedSteps,
    stepModels,
    stepThinkingLevels,
    chosenSteps,
    prRepoIds,
    toggleStep,
    updateStepModel,
    updateStepThinkingLevel,
    togglePrRepo,
    setSelectedSteps,
    setStepModels,
    setStepThinkingLevels,
    setPrRepoIds,
  };
}