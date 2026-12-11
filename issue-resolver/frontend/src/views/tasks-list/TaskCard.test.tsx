import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { TaskStatus } from '@issue-resolver/shared';
import TaskCard from './TaskCard';
import type { CardActions, IssueWithActiveStep } from './types';

const actions: CardActions = {
  open: vi.fn(),
  openResult: vi.fn(),
  remove: vi.fn(),
  stopDevServers: vi.fn(),
};

function makeCardIssue(
  overrides: Partial<IssueWithActiveStep> = {},
): IssueWithActiveStep {
  return {
    id: '1',
    title: 'A task',
    jira_issue_url: null,
    repositories: [],
    pipeline_steps: ['resolve'],
    status: TaskStatus.running,
    created_at: '2026-10-09T00:00:00.000Z',
    updated_at: '2026-10-09T00:00:00.000Z',
    ...overrides,
  } as IssueWithActiveStep;
}

function renderCard(overrides: Partial<IssueWithActiveStep> = {}) {
  render(
    <TaskCard
      issue={makeCardIssue(overrides)}
      index={0}
      savedRepos={null}
      now={Date.parse('2026-10-09T00:01:00.000Z')}
      deleting={false}
      actions={actions}
    />,
  );
}

afterEach(cleanup);

describe('ширина плана на карточке', () => {
  it('не показывает план для одного исполнителя', () => {
    renderCard({ planExecutors: 1 });
    expect(screen.queryByTestId('plan-executors-badge')).toBeNull();
  });

  it('показывает план, когда исполнителей больше одного', () => {
    renderCard({ planExecutors: 3 });
    expect(screen.getByTestId('plan-executors-badge')).toHaveTextContent('план 3');
  });

  it('не показывает план у завершённой задачи', () => {
    renderCard({ status: TaskStatus.completed, planExecutors: 3 });
    expect(screen.queryByTestId('plan-executors-badge')).toBeNull();
  });
});

describe('живые потоки на карточке', () => {
  it('не показывает счётчик при нуле потоков', () => {
    renderCard({ liveStreams: 0 });
    expect(screen.queryByTestId('live-streams-badge')).toBeNull();
  });

  it('показывает наблюдённое число потоков', () => {
    renderCard({ liveStreams: 4 });
    expect(screen.getByTestId('live-streams-badge')).toHaveTextContent('4');
  });

  it('не показывает потоки у завершённой задачи', () => {
    renderCard({ status: TaskStatus.completed, liveStreams: 4 });
    expect(screen.queryByTestId('live-streams-badge')).toBeNull();
  });
});

describe('делегированный расход на карточке', () => {
  it('не показывает бейдж без делегирований', () => {
    renderCard({ delegatedCalls: 0, delegatedTokens: 0 });
    expect(screen.queryByTestId('delegated-usage-badge')).toBeNull();
  });

  it('показывает токены и число вызовов', () => {
    renderCard({ delegatedCalls: 2, delegatedTokens: 190 });
    expect(screen.getByTestId('delegated-usage-badge')).toHaveTextContent('190');
    expect(screen.getByTestId('delegated-usage-badge')).toHaveTextContent('2');
  });

  it('показывает неучтённый расход, даже когда считанных вызовов нет', () => {
    renderCard({ delegatedCalls: 0, delegatedTokens: 0, delegatedMalformed: 2 });
    expect(screen.getByTestId('delegated-malformed')).toHaveTextContent('2');
  });

  it('не помечает неучтённый расход, когда его нет', () => {
    renderCard({ delegatedCalls: 1, delegatedTokens: 10, delegatedMalformed: 0 });
    expect(screen.queryByTestId('delegated-malformed')).toBeNull();
  });
});
