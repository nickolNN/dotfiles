import type {
  CreateIssueRequest,
  PipelineStep,
  StepModels,
  StepThinkingLevels,
  ThinkingLevel,
} from '@issue-resolver/shared';

export interface InitialRepository {
  id?: string;
  repo_id: string;
  repository_url?: string;
  base_branch: string;
  bootstrap_enabled?: boolean;
  dev_server?: boolean;
  create_mr?: boolean;
}

export interface IssueFormProps {
  initialData?: {
    title?: string;
    description?: string;
    jiraIssueUrl?: string;
    repositories?: InitialRepository[];
    pipelineSteps?: PipelineStep[];
    stepModels?: StepModels;
    stepThinkingLevels?: StepThinkingLevels;
    devopsModel?: string;
    devopsThinkingLevel?: ThinkingLevel | null;
    workerCount?: number | null;
  };
  onSubmit: (payload: CreateIssueRequest, files: File[]) => Promise<void>;
  defaultStepModels?: StepModels;
  defaultStepThinkingLevels?: StepThinkingLevels;
  submitLabel?: string;
  showSaveButton?: boolean;
  showRunButton?: boolean;
  showFiles?: boolean;
  error?: string | null;
  submitting?: boolean;
  onBack?: () => void;
  headerless?: boolean;
}
