import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DDL } from '../src/db/ddl';
import { runMigrations } from '../src/db/migrations';

const NOW = '2026-06-01T00:00:00.000Z';

function freshDb(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(DDL);
  return sqlite;
}

function seedLegacyRows(sqlite: Database.Database): {
  issueId: string;
  iterationId: string;
  runId: string;
} {
  const issueId = randomUUID();
  const iterationId = randomUUID();
  const runId = randomUUID();
  sqlite
    .prepare(
      `INSERT INTO issues (id, title, jira_issue_url, pipeline_steps, container_name, status, created_at, updated_at, step_models, step_thinking_levels)
       VALUES (?, 'Legacy', NULL, '["resolve"]', NULL, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      issueId,
      NOW,
      NOW,
      JSON.stringify({ resolve: 'm1', report: 'm-report' }),
      JSON.stringify({ report: 'low' }),
    );
  sqlite
    .prepare(
      `INSERT INTO iterations (id, issue_id, number, context, review_context, is_review_need, steps, status, created_at, updated_at, step_models, step_thinking_levels)
       VALUES (?, ?, 1, 'ctx', '', 0, '["resolve"]', 'completed', ?, ?, ?, ?)`,
    )
    .run(
      iterationId,
      issueId,
      NOW,
      NOW,
      JSON.stringify({ report: 'm-iter' }),
      JSON.stringify({ report: 'medium' }),
    );
  sqlite
    .prepare(
      `INSERT INTO step_runs (id, issue_id, iteration_id, step, attempt, status, context, created_at, updated_at)
       VALUES (?, ?, NULL, 'report', 1, 'success', 'post-iteration', ?, ?)`,
    )
    .run(runId, issueId, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO settings (key, value, created_at, updated_at)
       VALUES ('default_step_models', ?, ?, ?)`,
    )
    .run(
      JSON.stringify({
        stepModels: { report: 'm-default' },
        stepThinkingLevels: { report: 'low' },
      }),
      NOW,
      NOW,
    );
  return { issueId, iterationId, runId };
}

describe('миграция report → manager', () => {
  it('переименовывает step_runs.step и JSON-ключи issues/iterations/settings', () => {
    const sqlite = freshDb();
    const { issueId, iterationId, runId } = seedLegacyRows(sqlite);

    runMigrations(sqlite);

    const run = sqlite
      .prepare('SELECT step FROM step_runs WHERE id = ?')
      .get(runId) as { step: string };
    expect(run.step).toBe('manager');
    const issue = sqlite
      .prepare('SELECT step_models, step_thinking_levels FROM issues WHERE id = ?')
      .get(issueId) as { step_models: string; step_thinking_levels: string };
    expect(JSON.parse(issue.step_models)).toEqual({
      resolve: 'm1',
      manager: 'm-report',
    });
    expect(JSON.parse(issue.step_thinking_levels)).toEqual({ manager: 'low' });
    const iteration = sqlite
      .prepare(
        'SELECT step_models, step_thinking_levels FROM iterations WHERE id = ?',
      )
      .get(iterationId) as {
      step_models: string;
      step_thinking_levels: string;
    };
    expect(JSON.parse(iteration.step_models)).toEqual({ manager: 'm-iter' });
    expect(JSON.parse(iteration.step_thinking_levels)).toEqual({
      manager: 'medium',
    });
    const settings = sqlite
      .prepare("SELECT value FROM settings WHERE key = 'default_step_models'")
      .get() as { value: string };
    expect(JSON.parse(settings.value)).toEqual({
      stepModels: { manager: 'm-default' },
      stepThinkingLevels: { manager: 'low' },
    });
    sqlite.close();
  });

  it('идемпотентна: повторный прогон ничего не меняет и не падает', () => {
    const sqlite = freshDb();
    const { issueId, runId } = seedLegacyRows(sqlite);
    runMigrations(sqlite);
    const before = sqlite
      .prepare('SELECT step_models FROM issues WHERE id = ?')
      .get(issueId) as { step_models: string };

    expect(() => runMigrations(sqlite)).not.toThrow();

    const after = sqlite
      .prepare('SELECT step_models FROM issues WHERE id = ?')
      .get(issueId) as { step_models: string };
    expect(after.step_models).toBe(before.step_models);
    const runs = sqlite
      .prepare("SELECT COUNT(*) AS n FROM step_runs WHERE step = 'report'")
      .get() as { n: number };
    expect(runs.n).toBe(0);
    const manager = sqlite
      .prepare('SELECT step FROM step_runs WHERE id = ?')
      .get(runId) as { step: string };
    expect(manager.step).toBe('manager');
    sqlite.close();
  });

  it('существующий manager-ключ не перетирается legacy report-ключом', () => {
    const sqlite = freshDb();
    const issueId = randomUUID();
    sqlite
      .prepare(
        `INSERT INTO issues (id, title, jira_issue_url, pipeline_steps, container_name, status, created_at, updated_at, step_models)
         VALUES (?, 'Both', NULL, '["resolve"]', NULL, 'completed', ?, ?, ?)`,
      )
      .run(
        issueId,
        NOW,
        NOW,
        JSON.stringify({ report: 'old', manager: 'new' }),
      );

    runMigrations(sqlite);

    const issue = sqlite
      .prepare('SELECT step_models FROM issues WHERE id = ?')
      .get(issueId) as { step_models: string };
    expect(JSON.parse(issue.step_models)).toEqual({ manager: 'new' });
    sqlite.close();
  });
});