import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { PipelineStep, TaskStatus, ThinkingLevel } from '@issue-resolver/shared';
import type {
  StepModels,
  StepThinkingLevels,
} from '@issue-resolver/shared';
import { createDb } from '../src/db/client';
import type { Db } from '../src/db/client';
import { issues, iterations } from '../src/db/schema';
import {
  managerModelFor,
  managerThinkingLevelFor,
} from '../src/workflow/manager-settings';

const NOW = '2026-06-01T00:00:00.000Z';

function seedIssue(db: Db): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Модель менеджера',
      jira_issue_url: null,
      pipeline_steps: [PipelineStep.resolve],
      container_name: null,
      status: TaskStatus.draft,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return issueId;
}

function seedIteration(
  db: Db,
  issueId: string,
  number: number,
  fields: {
    model?: string;
    step_models?: StepModels;
    thinking_level?: ThinkingLevel;
    step_thinking_levels?: StepThinkingLevels;
    status?: TaskStatus;
  } = {},
): string {
  const id = randomUUID();
  db.insert(iterations)
    .values({
      id,
      issue_id: issueId,
      number,
      context: '',
      review_context: '',
      is_review_need: false,
      steps: [PipelineStep.resolve],
      model: fields.model ?? null,
      step_models: fields.step_models ?? null,
      thinking_level: fields.thinking_level ?? null,
      step_thinking_levels: fields.step_thinking_levels ?? null,
      status: fields.status ?? TaskStatus.completed,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

describe('managerModelFor', () => {
  it('явный ключ задачи перебивает карты итерации', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1, {
      model: 'iteration-model',
      step_models: { [PipelineStep.manager]: 'preset-manager' },
    });
    db.update(issues)
      .set({ step_models: { [PipelineStep.manager]: 'issue-manager' } })
      .where(eq(issues.id, issueId))
      .run();

    expect(managerModelFor(db, issueId, iterationId)).toBe('issue-manager');
    expect(managerModelFor(db, issueId)).toBe('issue-manager');
  });

  it('без явного ключа задачи — merged step_models.manager итерации', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1, {
      model: 'iteration-model',
      step_models: { [PipelineStep.manager]: 'preset-manager' },
    });

    expect(managerModelFor(db, issueId, iterationId)).toBe('preset-manager');
    expect(managerModelFor(db, issueId)).toBe('preset-manager');
  });

  it('без ключей — модель итерации, иначе undefined', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    expect(managerModelFor(db, issueId)).toBeUndefined();

    const iterationId = seedIteration(db, issueId, 1, {
      model: 'iteration-model',
    });
    expect(managerModelFor(db, issueId, iterationId)).toBe('iteration-model');
    expect(managerModelFor(db, issueId)).toBe('iteration-model');
  });

  it('iterationId выбирает итерацию, иначе последнюю завершённую', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const first = seedIteration(db, issueId, 1, {
      step_models: { [PipelineStep.manager]: 'first-manager' },
    });
    seedIteration(db, issueId, 2, {
      step_models: { [PipelineStep.manager]: 'second-manager' },
    });
    seedIteration(db, issueId, 3, {
      status: TaskStatus.pending,
      model: 'pending-model',
      step_models: { [PipelineStep.manager]: 'pending-manager' },
    });

    expect(managerModelFor(db, issueId)).toBe('second-manager');
    expect(managerModelFor(db, issueId, first)).toBe('first-manager');
  });
});

describe('managerThinkingLevelFor', () => {
  it('явный thinking задачи перебивает итерацию', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1, {
      step_thinking_levels: { [PipelineStep.manager]: ThinkingLevel.low },
    });
    db.update(issues)
      .set({
        step_thinking_levels: { [PipelineStep.manager]: ThinkingLevel.high },
      })
      .where(eq(issues.id, issueId))
      .run();

    expect(managerThinkingLevelFor(db, issueId, iterationId)).toBe(
      ThinkingLevel.high,
    );
    expect(managerThinkingLevelFor(db, issueId)).toBe(ThinkingLevel.high);
  });

  it('без явного — step_thinking_levels.manager итерации, иначе undefined', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    expect(managerThinkingLevelFor(db, issueId)).toBeUndefined();

    const iterationId = seedIteration(db, issueId, 1, {
      thinking_level: ThinkingLevel.high,
      step_thinking_levels: { [PipelineStep.manager]: ThinkingLevel.low },
    });
    expect(managerThinkingLevelFor(db, issueId, iterationId)).toBe(
      ThinkingLevel.low,
    );
    expect(managerThinkingLevelFor(db, issueId)).toBe(ThinkingLevel.low);
  });

  it('thinking_level итерации не подменяет отсутствующий ключ manager', () => {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1, {
      thinking_level: ThinkingLevel.high,
    });

    expect(managerThinkingLevelFor(db, issueId, iterationId)).toBeUndefined();
    expect(managerThinkingLevelFor(db, issueId)).toBeUndefined();
  });
});