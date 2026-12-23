import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  DesiredResult,
  PipelineStep,
  TaskStatus,
  ThinkingLevel,
} from '@issue-resolver/shared';
import type {
  ModelDescriptor,
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import { createDb } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';
import { ConfigModelSource } from '../src/models/source';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import { setSetting } from '../src/repositories/settings.repo';
import type { IterationRunDeps } from '../src/workflow/service-contracts';
import {
  DEFAULT_STEP_MODELS_KEY,
  readStepModelDefaults,
  resolveStepModels,
  resolveStepThinkingLevels,
} from '../src/workflow/step-model-defaults';

const mocks = vi.hoisted(() => ({
  prepareIssueWorkspace: vi.fn(),
  runIssueIteration: vi.fn(),
}));

vi.mock('../src/workflow/prepare-issue-workspace', () => ({
  prepareIssueWorkspace: mocks.prepareIssueWorkspace,
}));
vi.mock('../src/workflow/run-issue-iteration', () => ({
  runIssueIteration: mocks.runIssueIteration,
}));

const { createNextIteration } = await import('../src/workflow/start-iteration');

const FULL_CATALOG: ModelDescriptor[] = [
  { id: 'qwen4-max', provider: 'provider1' },
  { id: 'qwen3.8-flash', provider: 'provider1' },
];

const PRESET: StepModels = {
  [PipelineStep.refine]: 'provider1/qwen4-max',
  [PipelineStep.resolve]: 'provider1/qwen4-max',
  [PipelineStep.review]: 'provider1/qwen4-max',
  [PipelineStep.test]: 'provider1/qwen3.8-flash',
  [PipelineStep.pr]: 'provider1/qwen3.8-flash',
  [PipelineStep.manager]: 'provider1/qwen3.8-flash',
  [PipelineStep.devops]: 'provider1/qwen3.8-flash',
};

const THINKING_PRESET: StepThinkingLevels = {
  [PipelineStep.refine]: ThinkingLevel.high,
  [PipelineStep.resolve]: ThinkingLevel.high,
  [PipelineStep.review]: ThinkingLevel.high,
  [PipelineStep.test]: ThinkingLevel.low,
  [PipelineStep.pr]: ThinkingLevel.low,
  [PipelineStep.manager]: ThinkingLevel.low,
  [PipelineStep.devops]: ThinkingLevel.low,
};

const STORED_DEFAULTS = {
  stepModels: PRESET,
  stepThinkingLevels: THINKING_PRESET,
  childModels: {},
  childThinkingLevels: {},
};

describe('resolveStepModels', () => {
  it('пресет из базы с полным каталогом даёт всю карту', async () => {
    const merged = await resolveStepModels(
      undefined,
      new ConfigModelSource(FULL_CATALOG),
      PRESET,
    );
    expect(merged).toEqual(PRESET);
  });

  it('отсутствующий в каталоге id пресета опускается, остальные остаются', async () => {
    const merged = await resolveStepModels(
      undefined,
      new ConfigModelSource([{ id: 'qwen4-max', provider: 'provider1' }]),
      PRESET,
    );
    expect(merged).toEqual({
      [PipelineStep.refine]: 'provider1/qwen4-max',
      [PipelineStep.resolve]: 'provider1/qwen4-max',
      [PipelineStep.review]: 'provider1/qwen4-max',
    });
  });

  it('голый id пресета не проходит проверку каталога', async () => {
    const merged = await resolveStepModels(
      undefined,
      new ConfigModelSource(FULL_CATALOG),
      { [PipelineStep.resolve]: 'qwen4-max' },
    );
    expect(merged).toEqual({});
  });

  it('id из чужого провайдера не угадывается по локальному каталогу', async () => {
    const merged = await resolveStepModels(
      undefined,
      new ConfigModelSource(FULL_CATALOG),
      {
        [PipelineStep.resolve]: 'other-provider/qwen4-max',
        [PipelineStep.manager]: 'provider1/qwen9-flash',
      },
    );
    expect(merged).toEqual({});
  });

  it('явное значение перебивает пресет', async () => {
    const merged = await resolveStepModels(
      { [PipelineStep.refine]: 'provider1/qwen3.8-flash' },
      new ConfigModelSource(FULL_CATALOG),
      PRESET,
    );
    expect(merged[PipelineStep.refine]).toBe('provider1/qwen3.8-flash');
    expect(merged[PipelineStep.resolve]).toBe('provider1/qwen4-max');
  });

  it('явное значение вне каталога сохраняется без проверки', async () => {
    const merged = await resolveStepModels(
      { [PipelineStep.resolve]: 'ghost/unknown-model' },
      new ConfigModelSource(FULL_CATALOG),
      PRESET,
    );
    expect(merged[PipelineStep.resolve]).toBe('ghost/unknown-model');
    expect(merged[PipelineStep.refine]).toBe('provider1/qwen4-max');
  });

  it('пустой или отсутствующий пресет без явных значений даёт пустой результат', async () => {
    expect(
      await resolveStepModels(undefined, new ConfigModelSource(FULL_CATALOG)),
    ).toEqual({});
    expect(
      await resolveStepModels(undefined, new ConfigModelSource(FULL_CATALOG), {}),
    ).toEqual({});
  });

  it('пустой каталог опускает весь пресет', async () => {
    const merged = await resolveStepModels(
      undefined,
      new ConfigModelSource([]),
      PRESET,
    );
    expect(merged).toEqual({});
  });

  it('недостающий или падающий источник не бросает и не мешает явным значениям', async () => {
    const explicit = { [PipelineStep.pr]: 'ghost/model' };
    expect(await resolveStepModels(explicit, undefined, PRESET)).toEqual(explicit);
    const broken = { list: () => Promise.reject(new Error('catalog down')) };
    expect(await resolveStepModels(explicit, broken, PRESET)).toEqual(explicit);
  });
});

describe('readStepModelDefaults', () => {
  const EMPTY_CHILD = { childModels: {}, childThinkingLevels: {} };
  const empty = { stepModels: {}, stepThinkingLevels: {}, ...EMPTY_CHILD };

  it('отсутствующая настройка даёт пустые карты', () => {
    expect(readStepModelDefaults(createDb(':memory:'))).toEqual(empty);
  });

  it('битый JSON или неверная форма дают пустые карты, не бросают', () => {
    const db = createDb(':memory:');
    setSetting(db, DEFAULT_STEP_MODELS_KEY, '{not json');
    expect(readStepModelDefaults(db)).toEqual(empty);
    setSetting(db, DEFAULT_STEP_MODELS_KEY, JSON.stringify({ bogus: 'x' }));
    expect(readStepModelDefaults(db)).toEqual(empty);
    setSetting(
      db,
      DEFAULT_STEP_MODELS_KEY,
      JSON.stringify({ stepModels: { refine: 5 } }),
    );
    expect(readStepModelDefaults(db)).toEqual(empty);
    setSetting(
      db,
      DEFAULT_STEP_MODELS_KEY,
      JSON.stringify({
        stepModels: PRESET,
        stepThinkingLevels: { resolve: 'bogus' },
      }),
    );
    expect(readStepModelDefaults(db)).toEqual(empty);
  });

  it('полная форма читается как есть', () => {
    const db = createDb(':memory:');
    setSetting(db, DEFAULT_STEP_MODELS_KEY, JSON.stringify(STORED_DEFAULTS));
    expect(readStepModelDefaults(db)).toEqual(STORED_DEFAULTS);
  });

  it('форма без thinking-части читается с пустой thinking-картой', () => {
    const db = createDb(':memory:');
    setSetting(
      db,
      DEFAULT_STEP_MODELS_KEY,
      JSON.stringify({ stepModels: PRESET }),
    );
    expect(readStepModelDefaults(db)).toEqual({
      stepModels: PRESET,
      stepThinkingLevels: {},
      ...EMPTY_CHILD,
    });
  });

  it('легаси-форма голой карты моделей ещё читается', () => {
    const db = createDb(':memory:');
    setSetting(db, DEFAULT_STEP_MODELS_KEY, JSON.stringify(PRESET));
    expect(readStepModelDefaults(db)).toEqual({
      stepModels: PRESET,
      stepThinkingLevels: {},
      ...EMPTY_CHILD,
    });
  });

  it('читает сохранённые модели детей и thinking', () => {
    const db = createDb(':memory:');
    setSetting(
      db,
      DEFAULT_STEP_MODELS_KEY,
      JSON.stringify({
        stepModels: {},
        stepThinkingLevels: {},
        childModels: { viewer: 'provider1/qwen3.8-flash' },
        childThinkingLevels: { viewer: 'low' },
      }),
    );
    expect(readStepModelDefaults(db)).toEqual({
      stepModels: {},
      stepThinkingLevels: {},
      childModels: { viewer: 'provider1/qwen3.8-flash' },
      childThinkingLevels: { viewer: 'low' },
    });
  });
});

describe('resolveStepThinkingLevels', () => {
  it('пресет сохраняется для шагов с разрешённой моделью', () => {
    expect(resolveStepThinkingLevels(undefined, THINKING_PRESET, PRESET)).toEqual(
      THINKING_PRESET,
    );
  });

  it('явное значение перебивает пресет без проверки', () => {
    const merged = resolveStepThinkingLevels(
      { [PipelineStep.resolve]: ThinkingLevel.off },
      THINKING_PRESET,
      PRESET,
    );
    expect(merged[PipelineStep.resolve]).toBe(ThinkingLevel.off);
    expect(merged[PipelineStep.refine]).toBe(ThinkingLevel.high);
  });

  it('thinking опускается вместе с опущенной моделью шага', () => {
    const merged = resolveStepThinkingLevels(undefined, THINKING_PRESET, {
      [PipelineStep.refine]: 'provider1/qwen4-max',
    });
    expect(merged).toEqual({ [PipelineStep.refine]: ThinkingLevel.high });
  });

  it('явная модель вне каталога сохраняет thinking пресета', () => {
    const merged = resolveStepThinkingLevels(undefined, THINKING_PRESET, {
      [PipelineStep.resolve]: 'ghost/unknown-model',
    });
    expect(merged).toEqual({ [PipelineStep.resolve]: ThinkingLevel.high });
  });

  it('пустой пресет даёт только явные значения', () => {
    expect(resolveStepThinkingLevels(undefined, {}, PRESET)).toEqual({});
    const explicit = { [PipelineStep.pr]: ThinkingLevel.max };
    expect(resolveStepThinkingLevels(explicit, {}, {})).toEqual(explicit);
  });
});

describe('createNextIteration — пресет моделей и thinking из базы', () => {
  beforeEach(() => {
    mocks.prepareIssueWorkspace.mockReset();
    mocks.runIssueIteration.mockReset();
    mocks.prepareIssueWorkspace.mockResolvedValue([]);
    mocks.runIssueIteration.mockResolvedValue(undefined);
  });

  function setupDb(
    withPreset: boolean,
    catalog: ModelDescriptor[] = FULL_CATALOG,
  ) {
    const db = createDb(':memory:');
    const issueId = randomUUID();
    const now = new Date().toISOString();
    db.insert(issues)
      .values({
        id: issueId,
        title: 'Дефолты моделей',
        jira_issue_url: null,
        pipeline_steps: [PipelineStep.resolve],
        container_name: null,
        status: TaskStatus.draft,
        created_at: now,
        updated_at: now,
      })
      .run();
    if (withPreset) {
      setSetting(db, DEFAULT_STEP_MODELS_KEY, JSON.stringify(STORED_DEFAULTS));
    }
    const deps = {
      container: new FakeContainerController(),
      git: new FakeGitService(),
      mr: new FakeMrClient(),
      pi: new FakePiRunner(),
      sse: new InMemorySseHub(),
      control: new InMemoryStepSessionRegistry(),
      workspaceRoot: '/tmp/step-model-defaults',
      local: true,
      modelSource: new ConfigModelSource(catalog),
    } as IterationRunDeps;
    return { db, issueId, deps };
  }

  function inputFor(
    issueId: string,
    extra: Partial<{
      step_models: StepModels;
      step_thinking_levels: StepThinkingLevels;
    }> = {},
  ) {
    return {
      issue: {
        id: issueId,
        title: 'Дефолты моделей',
        pipelineSteps: [PipelineStep.resolve],
        description: '',
        desiredResult: DesiredResult.md,
        jiraIssueUrl: null,
      },
      iteration: {
        issueId,
        context: '',
        reviewContext: '',
        isReviewNeed: false,
        steps: [PipelineStep.resolve],
        ...extra,
      },
      repositories: [],
      devops: {},
    };
  }

  function rowOf(db: ReturnType<typeof createDb>, id: string) {
    return db.select().from(iterations).where(eq(iterations.id, id)).get();
  }

  it('сохраняет пресет моделей и thinking в строке итерации', async () => {
    const { db, issueId, deps } = setupDb(true);

    const created = await createNextIteration(db, deps, inputFor(issueId));

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.iteration.step_models).toEqual(PRESET);
    expect(created.iteration.step_thinking_levels).toEqual(THINKING_PRESET);
    const row = rowOf(db, created.iteration.id);
    expect(row?.step_models).toEqual(PRESET);
    expect(row?.step_thinking_levels).toEqual(THINKING_PRESET);
  });

  it('devops-пресет доезжает до строки итерации и опускается без каталога', async () => {
    const full = setupDb(true);
    const created = await createNextIteration(
      full.db,
      full.deps,
      inputFor(full.issueId),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.iteration.step_models?.[PipelineStep.devops]).toBe(
      'provider1/qwen3.8-flash',
    );
    expect(
      created.iteration.step_thinking_levels?.[PipelineStep.devops],
    ).toBe(ThinkingLevel.low);
    const row = rowOf(full.db, created.iteration.id);
    expect(row?.step_models?.[PipelineStep.devops]).toBe(
      'provider1/qwen3.8-flash',
    );

    const partial = setupDb(true, [{ id: 'qwen4-max', provider: 'provider1' }]);
    const dropped = await createNextIteration(
      partial.db,
      partial.deps,
      inputFor(partial.issueId),
    );
    expect(dropped.ok).toBe(true);
    if (!dropped.ok) return;
    expect(
      dropped.iteration.step_models?.[PipelineStep.devops],
    ).toBeUndefined();
    expect(
      dropped.iteration.step_thinking_levels?.[PipelineStep.devops],
    ).toBeUndefined();
  });

  it('без пресета и без явных значений карты остаются пустыми', async () => {
    const { db, issueId, deps } = setupDb(false);

    const created = await createNextIteration(db, deps, inputFor(issueId));

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.iteration.step_models ?? {}).toEqual({});
    expect(created.iteration.step_thinking_levels ?? {}).toEqual({});
  });

  it('явный thinking итерации перебивает пресет, модель остаётся из пресета', async () => {
    const { db, issueId, deps } = setupDb(true);

    const created = await createNextIteration(
      db,
      deps,
      inputFor(issueId, {
        step_thinking_levels: { [PipelineStep.resolve]: ThinkingLevel.off },
      }),
    );

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.iteration.step_thinking_levels).toEqual({
      ...THINKING_PRESET,
      [PipelineStep.resolve]: ThinkingLevel.off,
    });
    expect(created.iteration.step_models).toEqual(PRESET);
  });

  it('опущенная каталогом модель уносит с собой thinking пресета', async () => {
    const { db, issueId, deps } = setupDb(true, [
      { id: 'qwen4-max', provider: 'provider1' },
    ]);

    const created = await createNextIteration(db, deps, inputFor(issueId));

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.iteration.step_models).toEqual({
      [PipelineStep.refine]: 'provider1/qwen4-max',
      [PipelineStep.resolve]: 'provider1/qwen4-max',
      [PipelineStep.review]: 'provider1/qwen4-max',
    });
    expect(created.iteration.step_thinking_levels).toEqual({
      [PipelineStep.refine]: ThinkingLevel.high,
      [PipelineStep.resolve]: ThinkingLevel.high,
      [PipelineStep.review]: ThinkingLevel.high,
    });
  });

  it('явные значения задачи важнее пресета, thinking задачи тоже', async () => {
    const { db, issueId, deps } = setupDb(true);
    db.update(issues)
      .set({
        step_models: { [PipelineStep.resolve]: 'ghost/issue-model' },
        step_thinking_levels: { [PipelineStep.resolve]: ThinkingLevel.minimal },
      })
      .where(eq(issues.id, issueId))
      .run();

    const created = await createNextIteration(db, deps, inputFor(issueId));

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.iteration.step_models?.[PipelineStep.resolve]).toBe(
      'ghost/issue-model',
    );
    expect(
      created.iteration.step_thinking_levels?.[PipelineStep.resolve],
    ).toBe(ThinkingLevel.minimal);
    expect(created.iteration.step_models?.[PipelineStep.refine]).toBe(
      'provider1/qwen4-max',
    );
    expect(created.iteration.step_thinking_levels?.[PipelineStep.refine]).toBe(
      ThinkingLevel.high,
    );
  });
});