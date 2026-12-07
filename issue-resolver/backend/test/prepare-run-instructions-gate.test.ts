import { RunInstructionsStatus } from '@issue-resolver/shared';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/client';
import { issueRepositories, issues, repositories } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { repoName } from '../src/git/paths';
import { prepareWorkspace } from '../src/workflow/engine';
import { dbRunInstructionsStore } from '../src/workflow/db-adapters';
import { RUN_INSTRUCTIONS_FILE } from '../src/workflow/devops';
import { FakeDevOpsAgent } from './fixtures/fake-devops';

const NOW = '2026-12-04T00:00:00Z';
const APP_URL = 'https://git.example.com/acme/app.git';
const HOST = 'issue-1';

const roots: string[] = [];
let database: Db | undefined;

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  database = undefined;
});

function seed(rowId: string, branch = 'main'): void {
  const db = createDb(':memory:');
  database = db;
  db.insert(issues)
    .values({
      id: HOST,
      title: 'Задача с двумя preparation',
      pipeline_steps: ['resolve'],
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(issueRepositories)
    .values({
      id: rowId,
      issue_id: HOST,
      repository_url: APP_URL,
      branch_name: branch,
      create_mr: false,
      bootstrap_enabled: true,
      dev_server: false,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function rowStatus(db: Db, rowId: string): string | undefined {
  return db
    .select({ status: issueRepositories.run_instructions_status })
    .from(issueRepositories)
    .where(eq(issueRepositories.id, rowId))
    .get()?.status;
}

function checkoutDir(root: string): string {
  return join(root, HOST, repoName(APP_URL));
}

function writeInstructions(root: string): string {
  mkdirSync(checkoutDir(root), { recursive: true });
  const file = join(checkoutDir(root), RUN_INSTRUCTIONS_FILE);
  writeFileSync(file, '# Run\nnpm ci\n');
  return file;
}

async function prepare(
  root: string,
  agent: FakeDevOpsAgent,
  bootstrap = true,
): Promise<void> {
  const db = database;
  if (!db) throw new Error('seed is required');
  await prepareWorkspace(
    {
      container: new FakeContainerController(),
      git: new FakeGitService(),
      workspaceRoot: root,
      devops: () => agent,
      runInstructions: dbRunInstructionsStore(db),
      devServerPort: 5199,
    },
    { id: HOST },
    [
      {
        id: 'row-1',
        repository_url: APP_URL,
        base_branch: 'main',
        bootstrap_enabled: bootstrap,
      },
    ],
  );
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-instructions-gate-'));
  roots.push(root);
  return root;
}

describe('второе preparation не зовёт DevOps-агента для готовой строки', () => {
  it('строка generated с инструкциями в этой копии пропускается', async () => {
    seed('row-1');
    const root = tempRoot();
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm ci',
    });

    await prepare(root, agent);
    expect(agent.calls).toHaveLength(1);
    expect(rowStatus(database!, 'row-1')).toBe(RunInstructionsStatus.generated);

    writeInstructions(root);
    await prepare(root, agent);
    expect(agent.calls).toHaveLength(1);
  });

  it('generated без RUN_INSTRUCTIONS.md в копии анализируется снова', async () => {
    seed('row-1');
    const root = tempRoot();
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm ci',
    });

    await prepare(root, agent);
    await prepare(root, agent);

    expect(agent.calls).toHaveLength(2);
    expect(existsSync(join(checkoutDir(root), RUN_INSTRUCTIONS_FILE))).toBe(
      false,
    );
  });

  it('инвалидированная строка анализируется снова, даже когда файл на месте', async () => {
    seed('row-1');
    const root = tempRoot();
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm ci',
    });

    await prepare(root, agent);
    writeInstructions(root);
    await prepare(root, agent);
    expect(agent.calls).toHaveLength(1);

    database!.update(issueRepositories)
      .set({
        run_instructions: null,
        run_instructions_status: RunInstructionsStatus.failed,
      })
      .where(eq(issueRepositories.id, 'row-1'))
      .run();
    await prepare(root, agent);
    expect(agent.calls).toHaveLength(2);

    database!.update(issueRepositories)
      .set({
        run_instructions: null,
        run_instructions_status: RunInstructionsStatus.unknown,
      })
      .where(eq(issueRepositories.id, 'row-1'))
      .run();
    await prepare(root, agent);
    expect(agent.calls).toHaveLength(3);
  });

  it('кэш реестра не пропускает строку другой задачи: файла в её копии нет', async () => {
    seed('row-1');
    const mirror = database!;
    mirror
      .insert(repositories)
      .values({
        id: 'global-1',
        url: APP_URL,
        run_instructions: '# Из реестра',
        run_instructions_status: RunInstructionsStatus.generated,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    mirror
      .update(issueRepositories)
      .set({ run_instructions: '# Из реестра', run_instructions_status: RunInstructionsStatus.generated })
      .where(eq(issueRepositories.id, 'row-1'))
      .run();

    const root = tempRoot();
    const agent = new FakeDevOpsAgent({ success: true, instructions: '# Свои' });

    await prepare(root, agent);

    expect(agent.calls).toHaveLength(1);
    expect(rowStatus(mirror, 'row-1')).toBe(RunInstructionsStatus.generated);
  });

  it('строка без bootstrap не анализируется независимо от кэша', async () => {
    seed('row-1');
    const root = tempRoot();
    const agent = new FakeDevOpsAgent({ success: true, instructions: '# Run' });

    await prepare(root, agent, false);

    expect(agent.calls).toHaveLength(0);
  });
});
