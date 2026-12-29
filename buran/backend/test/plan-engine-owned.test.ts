import { describe, expect, it } from 'vitest';
import { engineOwnedPlanProblem } from '../src/workflow/plan-brief';

const INCIDENT = [
  '### pr — publishes (pipeline step, not an executor stage)',
  '',
  '1. Read the corrected tree.',
  '2. `git push --force-with-lease` (lease `26b0c189`).',
  '',
  'Acceptance: (pr step) Branch force-pushed with lease; MR #629 open, target dev.',
].join('\n');

describe('engineOwnedPlanProblem', () => {
  it('отклоняет план, назначающий push шагу pr', () => {
    expect(engineOwnedPlanProblem(INCIDENT)).not.toBeNull();
  });

  it('отклоняет русский приказ пушить', () => {
    const plan = ['### pr — публикация', 'Шаг pr пушит ветку в origin.'].join('\n');
    expect(engineOwnedPlanProblem(plan)).not.toBeNull();
  });

  it('отклоняет приказ создать MR шагу', () => {
    const plan = ['### pr', 'Create a merge request into dev.'].join('\n');
    expect(engineOwnedPlanProblem(plan)).not.toBeNull();
  });

  it('пропускает описание того, что делает бэкенд', () => {
    const plan = [
      '### pr',
      'The backend pushes the branch (git push) and refreshes MR #629.',
    ].join('\n');
    expect(engineOwnedPlanProblem(plan)).toBeNull();
  });

  it('пропускает запрет и русское «движок пушит»', () => {
    expect(
      engineOwnedPlanProblem(
        ['### resolve', "Do not push: git push is the engine's job."].join('\n'),
      ),
    ).toBeNull();
    expect(
      engineOwnedPlanProblem(['### pr', 'Движок пушит ветку сам.'].join('\n')),
    ).toBeNull();
    expect(
      engineOwnedPlanProblem(['### resolve', 'Не пушить — это делает бэкенд.'].join('\n')),
    ).toBeNull();
  });

  it('пропускает упоминание без назначения шагу', () => {
    expect(
      engineOwnedPlanProblem(['## Notes', 'git push is fast'].join('\n')),
    ).toBeNull();
  });

  it('без плана — нет проблемы', () => {
    expect(engineOwnedPlanProblem(null)).toBeNull();
  });
});
