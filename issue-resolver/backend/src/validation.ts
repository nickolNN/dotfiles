import { z } from 'zod';
import { CHILD_AGENT_NAMES, DesiredResult, PipelineStep, ThinkingLevel } from '@issue-resolver/shared';

export const PIPELINE_STEPS = [
  PipelineStep.refine,
  PipelineStep.resolve,
  PipelineStep.review,
  PipelineStep.test,
  PipelineStep.pr,
] as const;

const STEP_MODEL_KEYS = [...PIPELINE_STEPS, PipelineStep.manager, PipelineStep.devops] as const;

export const stepModelsSchema = z.record(z.enum(STEP_MODEL_KEYS), z.string());

const selectedStepsSchema = z
  .array(z.enum(PIPELINE_STEPS))
  .min(1, 'выберите хотя бы один шаг пайплайна');

const thinkingLevelSchema = z.enum(
  Object.values(ThinkingLevel) as [ThinkingLevel, ...ThinkingLevel[]],
);

const STEP_THINKING_KEYS = [...PIPELINE_STEPS, PipelineStep.manager, PipelineStep.devops] as const;

const stepThinkingLevelsSchema = z
  .record(z.enum(STEP_THINKING_KEYS), thinkingLevelSchema)
  .optional();

export const childModelsSchema = z.record(z.enum(CHILD_AGENT_NAMES), z.string());

const childThinkingLevelsSchema = z
  .record(z.enum(CHILD_AGENT_NAMES), thinkingLevelSchema)
  .optional();

const repoLocationSchema = z
  .string()
  .refine((value) => z.string().url().safeParse(value).success, {
    message: 'repository_url должен быть URL',
  });

export const issueRepositoryInputSchema = z.object({
  repo_id: z.string().uuid().optional(),
  repository_url: repoLocationSchema.optional(),
  base_branch: z.string().min(1).optional(),
  create_mr: z.boolean().optional(),
  bootstrap_enabled: z.boolean().default(true),
  dev_server: z.boolean().optional(),
});

const issueRepositoryRowSchema = issueRepositoryInputSchema.extend({
  id: z.string().uuid().optional(),
  bootstrap_enabled: z.boolean().optional(),
});

function requireRepositoryTarget(
  repository: {
    repo_id?: string;
    repository_url?: string;
    base_branch?: string;
  },
  ctx: z.RefinementCtx,
): void {
  if (!repository.repo_id && !repository.repository_url) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'repo_id или repository_url обязателен',
      path: ['repo_id'],
    });
  }
  if (!repository.repo_id && !repository.base_branch) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'base_branch обязателен, если не указан repo_id',
      path: ['base_branch'],
    });
  }
}

export const MULTIPLE_DEV_SERVERS_MESSAGE =
  'точка входа dev-сервера может быть только одна';

export function isDevServerEntry(repository: {
  dev_server?: boolean;
}): boolean {
  return repository.dev_server === true;
}

export function devServerEntryConflict(
  repositories: readonly { dev_server?: boolean }[],
): string | null {
  return repositories.filter(isDevServerEntry).length > 1
    ? MULTIPLE_DEV_SERVERS_MESSAGE
    : null;
}

export const DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE =
  'точка входа dev-сервера требует включённого bootstrap: без инструкции DevOps-агент не создаст DEV_SERVER.sh';

export function devServerBootstrapConflict(repository: {
  dev_server?: boolean;
  bootstrap_enabled?: boolean;
}): string | null {
  return isDevServerEntry(repository) && repository.bootstrap_enabled === false
    ? DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE
    : null;
}

function requireBootstrapForDevServer(
  repository: {
    bootstrap_enabled?: boolean;
    dev_server?: boolean;
  },
  ctx: z.RefinementCtx,
): void {
  const conflict = devServerBootstrapConflict(repository);
  if (conflict) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: conflict,
      path: ['dev_server'],
    });
  }
}

function withRepositoryRules<T extends z.ZodTypeAny>(schema: T) {
  return schema.superRefine((repository, ctx) => {
    requireRepositoryTarget(repository, ctx);
    requireBootstrapForDevServer(repository, ctx);
  });
}

function requireSingleDevServer(
  repositories: readonly { dev_server?: boolean }[],
  ctx: z.RefinementCtx,
): void {
  const conflict = devServerEntryConflict(repositories);
  if (conflict) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: conflict,
      path: ['repositories'],
    });
  }
}

const issueTitleSchema = z
  .string()
  .trim()
  .min(1, 'title обязателен')
  .max(200, 'title не длиннее 200 символов');

export const createIssueRequestSchema = z
  .object({
    title: issueTitleSchema.optional(),
    jira_issue_url: z.string().url().optional(),
    repositories: z
      .array(withRepositoryRules(issueRepositoryInputSchema))
      .optional(),
    additional_context: z.string().optional(),
    desired_result: z
      .enum(Object.values(DesiredResult) as [DesiredResult, ...DesiredResult[]])
      .optional(),
    review_context: z.string().optional(),
    is_review_need: z.boolean().optional(),
    pipeline_steps: selectedStepsSchema.optional(),
    tag_id: z.string().optional(),
    model: z.string().optional(),
    step_models: stepModelsSchema.optional(),
    devops_model: z.string().optional(),
    devops_thinking_level: thinkingLevelSchema.optional(),
    thinking_level: thinkingLevelSchema.optional(),
    step_thinking_levels: stepThinkingLevelsSchema,
    worker_count: z.number().int().min(0).optional(),
    run_immediately: z.boolean().optional(),
  })
  .refine(
    (data) => Boolean(data.title?.trim()) || Boolean(data.jira_issue_url),
    {
      message: 'title обязателен, если не указан jira_issue_url',
      path: ['title'],
    },
  )
  .superRefine((data, ctx) => {
    requireSingleDevServer(data.repositories ?? [], ctx);
  });

export const createIterationRequestSchema = z.object({
  context: z.string().min(1),
  review_context: z.string().optional(),
  is_review_need: z.boolean().optional(),
  steps: selectedStepsSchema.optional(),
  pr_repository_ids: z.array(z.string()).optional(),
  model: z.string().optional(),
  step_models: stepModelsSchema.optional(),
  devops_model: z.string().optional(),
  devops_thinking_level: thinkingLevelSchema.optional(),
  thinking_level: thinkingLevelSchema.optional(),
  step_thinking_levels: stepThinkingLevelsSchema,
  worker_count: z.number().int().min(0).optional(),
});

export const validateReposRequestSchema = z.object({
  urls: z.array(z.string().url()).min(1, 'хотя бы один URL обязателен').max(20),
});

export const validateJiraUrlSchema = z.object({
  url: z.string().url('url должен быть валидным URL'),
});

export const createRepoRequestSchema = z.object({
  url: z.string().trim().url('url должен быть валидным URL'),
});

export const repoCredentialsSchema = z.object({
  testCredentials: z.string().nullable(),
});

export const createTagRequestSchema = z.object({
  name: z.string().min(1, 'name обязателен'),
  description: z.string().optional(),
  run_instructions: z.string().nullable().optional(),
  repositories: z
    .array(
      z.object({
        repository_id: z.string().uuid(),
        bootstrap_enabled: z.boolean().optional().default(true),
      }),
    )
    .min(1, 'хотя бы один репозиторий обязателен'),
});

export const updateHostnameRequestSchema = z.object({
  hostname: z.string().max(100, 'hostname не длиннее 100 символов'),
});

export const stepModelDefaultsSchema = z.object({
  stepModels: stepModelsSchema,
  stepThinkingLevels: stepThinkingLevelsSchema,
  childModels: childModelsSchema.optional(),
  childThinkingLevels: childThinkingLevelsSchema,
});

export const updateStepModelsRequestSchema = z.object({
  step_models: stepModelsSchema,
  step_thinking_levels: stepThinkingLevelsSchema,
  child_models: childModelsSchema.optional(),
  child_thinking_levels: childThinkingLevelsSchema,
});

export const startRetroRunRequestSchema = z.object({
  model: z.string().max(200).optional(),
  thinking_level: thinkingLevelSchema.optional(),
  session_limit: z.number().int().min(1).max(50).optional(),
  instructions: z
    .string()
    .max(4000, 'инструкции не длиннее 4000 символов')
    .optional(),
});

export const updateTagRequestSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  run_instructions: z.string().nullable().optional(),
  repositories: z
    .array(
      z.object({
        repository_id: z.string().uuid(),
        bootstrap_enabled: z.boolean().optional().default(true),
      }),
    )
    .optional(),
});

export const updateIssueRequestSchema = z.object({
  title: issueTitleSchema.optional(),
  jira_issue_url: z.string().url().optional().nullable(),
  description: z.string().optional(),
  desired_result: z
    .enum(Object.values(DesiredResult) as [DesiredResult, ...DesiredResult[]])
    .optional(),
  pipeline_steps: selectedStepsSchema.optional(),
  step_models: stepModelsSchema.optional(),
  thinking_level: thinkingLevelSchema.optional().nullable(),
  step_thinking_levels: stepThinkingLevelsSchema,
  devops_model: z.string().optional().nullable(),
  devops_thinking_level: thinkingLevelSchema.optional().nullable(),
  worker_count: z.number().int().min(0).optional().nullable(),
  tag_id: z.string().optional().nullable(),
  repositories: z.array(withRepositoryRules(issueRepositoryInputSchema)).optional(),
});

export const updateIssueRepositoriesRequestSchema = z.object({
  repositories: z
    .array(withRepositoryRules(issueRepositoryRowSchema))
    .min(1, 'хотя бы один репозиторий обязателен'),
});

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}