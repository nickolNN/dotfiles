import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PipelineStep, TaskStatus } from '@issue-resolver/shared';
import { createDb, type Db } from '../src/db/client';
import { issueRepositories, issues, repositories } from '../src/db/schema';
import { listIssueRepositories } from '../src/repositories/issue-repositories.repo';
import { getRepositoryTestCredentials } from '../src/repositories/repositories.repo';
import type {
  IterationRunDeps,
  RunIssueIterationInput,
} from '../src/workflow/service-contracts';
import {
  buildIterationRow,
  buildRunIterationInput,
} from '../src/workflow/iteration-run-input';

const NOW = '2026-12-03T00:00:00.000Z';
const APP_URL = 'https://example.com/acme/app.git';
const ADMIN_URL = 'https://example.com/acme/admin.git';
const APP_CREDENTIALS = 'https://dev.example.com · app · secret-app';
const ADMIN_CREDENTIALS = 'https://dev.example.com · admin · secret-admin';

let db: Db;
let workspaceRoot: string;
let root: string;

beforeEach(() => {
  db = createDb(':memory:');
  root = mkdtempSync(join(tmpdir(), 'ir-run-input-dev-'));
  workspaceRoot = join(root, 'workspaces');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seedIssue(devServerPort: number | null = 4300): string {
  const id = randomUUID();
  db.insert(issues)
    .values({
      id,
      title: 'Точка входа dev-сервера',
      jira_issue_url: null,
      pipeline_steps: [PipelineStep.resolve],
      container_name: null,
      status: TaskStatus.running,
      dev_server_port: devServerPort,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return id;
}

function seedRepositoryRow(
  issueId: string,
  row: {
    repository_url: string;
    bootstrap_enabled: boolean;
    dev_server: boolean;
  },
): void {
  db.insert(issueRepositories)
    .values({
      id: randomUUID(),
      issue_id: issueId,
      repository_url: row.repository_url,
      branch_name: 'main',
      create_mr: false,
      bootstrap_enabled: row.bootstrap_enabled,
      dev_server: row.dev_server,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function seedCatalogRepository(url: string, credentials: string): void {
  db.insert(repositories)
    .values({
      id: randomUUID(),
      url,
      full_name: `acme/${url.split('/').pop()}`,
      run_instructions: null,
      run_instructions_status: 'generated',
      test_credentials: credentials,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

async function runInputFor(
  issueId: string,
  selection: RunIssueIterationInput['repositories'],
) {
  const input: RunIssueIterationInput = {
    issue: {
      id: issueId,
      title: 'Точка входа dev-сервера',
      pipelineSteps: [PipelineStep.resolve],
      description: '',
    },
    iteration: {
      id: randomUUID(),
      issueId,
      number: 1,
      context: 'контекст итерации',
      steps: [PipelineStep.resolve],
    },
    repositories: selection,
    repoWorkspaces: [],
  };
  const deps = { workspaceRoot } as IterationRunDeps;
  return buildRunIterationInput(
    db,
    deps,
    input,
    buildIterationRow(input),
  );
}

function nonDevFirst(
  rows: ReturnType<typeof listIssueRepositories>,
): ReturnType<typeof listIssueRepositories> {
  return [...rows].sort((a, b) => Number(a.dev_server) - Number(b.dev_server));
}

describe('buildRunIterationInput — точка входа dev-сервера', () => {
  it('credentials берутся из строки с dev_server, а не из первой bootstrap-enabled', async () => {
    const issueId = seedIssue();
    seedCatalogRepository(APP_URL, APP_CREDENTIALS);
    seedCatalogRepository(ADMIN_URL, ADMIN_CREDENTIALS);
    seedRepositoryRow(issueId, {
      repository_url: APP_URL,
      bootstrap_enabled: true,
      dev_server: false,
    });
    seedRepositoryRow(issueId, {
      repository_url: ADMIN_URL,
      bootstrap_enabled: true,
      dev_server: true,
    });

    const selection = nonDevFirst(listIssueRepositories(db, issueId));
    expect(selection[0]?.repository_url).toBe(APP_URL);
    expect(selection[0]?.dev_server).toBe(false);
    expect(getRepositoryTestCredentials(db, APP_URL)).toBe(APP_CREDENTIALS);

    const result = await runInputFor(issueId, selection);

    expect(result.credentials).toBe(ADMIN_CREDENTIALS);
    expect(result.devServerPort).toBe(4300);
    expect(result.repositories).toHaveLength(2);
  });

  it('bootstrap_enabled больше не определяет точку входа', async () => {
    const issueId = seedIssue();
    seedCatalogRepository(APP_URL, APP_CREDENTIALS);
    seedCatalogRepository(ADMIN_URL, ADMIN_CREDENTIALS);
    seedRepositoryRow(issueId, {
      repository_url: APP_URL,
      bootstrap_enabled: true,
      dev_server: false,
    });
    seedRepositoryRow(issueId, {
      repository_url: ADMIN_URL,
      bootstrap_enabled: false,
      dev_server: true,
    });

    const result = await runInputFor(
      issueId,
      nonDevFirst(listIssueRepositories(db, issueId)),
    );

    expect(result.credentials).toBe(ADMIN_CREDENTIALS);
  });

  it('без строк dev_server credentials dev-сервера в вход не попадают', async () => {
    const issueId = seedIssue();
    seedCatalogRepository(APP_URL, APP_CREDENTIALS);
    seedCatalogRepository(ADMIN_URL, ADMIN_CREDENTIALS);
    seedRepositoryRow(issueId, {
      repository_url: APP_URL,
      bootstrap_enabled: true,
      dev_server: false,
    });
    seedRepositoryRow(issueId, {
      repository_url: ADMIN_URL,
      bootstrap_enabled: true,
      dev_server: false,
    });

    const selection = listIssueRepositories(db, issueId);

    expect(selection.every((row) => !row.dev_server)).toBe(true);
    expect((await runInputFor(issueId, selection)).credentials).toBeNull();
  });
});
