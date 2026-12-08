import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IssueRunKind,
  PipelineStep,
  RunInstructionsStatus,
  SessionAddress,
  StepRunStatus,
  TaskStatus,
  WorkspaceProgressStatus,
  WorkspaceProgressStep,
} from '@issue-resolver/shared';
import type { SSEEvent } from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import {
  issueRepositories,
  issues,
  repositories as repositoriesTable,
  stepRuns,
} from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import {
  CheckoutState,
  findCheckoutFor,
  type Checkout,
} from '../src/git/checkout';
import { FakeGitService } from '../src/git/service';
import type { GitContext } from '../src/git/exec';
import { prepareRepos } from '../src/git/prepare';
import type {
  GitPrepareInput,
  GitPrepareResult,
  RepoToPrepare,
} from '../src/git/types';
import { repoName } from '../src/git/paths';
import { InMemorySseHub } from '../src/sse/hub';
import {
  finishDevopsSession,
  isDevopsRunActive,
  startDevopsSession,
  type DevopsSessionHandle,
} from '../src/workflow/devops-session';
import {
  claimWorkspacePrepare,
  isWorkspacePreparing,
} from '../src/workflow/prepare-claim';
import {
  prepareIssueWorkspace,
  type PrepareIssueWorkspaceDeps,
} from '../src/workflow/prepare-issue-workspace';
import { RUN_INSTRUCTIONS_FILE } from '../src/workflow/devops';
import type { DevOpsResult } from '../src/workflow/devops';

const NOW = '2026-06-01T00:00:00.000Z';
const EXT = 'https://b.example.com/scm/kos/ext.git';
const BENCH = 'https://b.example.com/scm/kos/bench.git';
const CLIENTS = 'https://github.com/bitwarden/clients.git';
const CLIENTS_ROW: RepoToPrepare = {
  repository_url: CLIENTS,
  base_branch: 'main',
};

interface SeedRepository {
  id: string;
  repository_url: string;
  base_branch: string;
  bootstrap_enabled?: boolean;
  create_mr?: boolean;
  dev_server?: boolean;
  run_instructions?: string | null;
  run_instructions_status?: RunInstructionsStatus;
}

function unsetConfigField(repoDir: string, key: string): void {
  const configPath = join(repoDir, '.git', 'config');
  const field = key.split('.').pop() as string;
  const kept = readFileSync(configPath, 'utf-8')
    .split('\n')
    .filter((line) => !new RegExp(`^\\s*${field}\\s*=`, 'i').test(line));
  writeFileSync(configPath, kept.join('\n'));
}

function repo(
  id: string,
  url: string,
  extra: Partial<SeedRepository> = {},
): SeedRepository {
  return {
    id,
    repository_url: url,
    base_branch: 'main',
    bootstrap_enabled: true,
    dev_server: false,
    run_instructions: null,
    run_instructions_status: RunInstructionsStatus.unknown,
    ...extra,
  };
}

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-reuse-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeOrigin(
  repoDir: string,
  url: string,
  incomplete: 'shallow' | 'partial' | null = null,
): void {
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  const filter =
    incomplete === 'partial' ? '\n\tpartialclonefilter = blob:none' : '';
  writeFileSync(
    join(repoDir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}${filter}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`,
  );
  if (incomplete === 'shallow') {
    writeFileSync(join(repoDir, '.git', 'shallow'), '534caad000000000000000000000000000000000\n');
  }
}

function checkoutOf(
  workspaceDir: string,
  dirName: string,
  url: string,
  incomplete: 'shallow' | 'partial' | null = null,
): string {
  const dir = join(workspaceDir, dirName);
  writeOrigin(dir, url, incomplete);
  return dir;
}

function seededDb(repos: SeedRepository[]): { db: Db; issueId: string } {
  const db = createDb(':memory:');
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Повтор подготовки',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: TaskStatus.pending,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  for (const item of repos) {
    db.insert(repositoriesTable)
      .values({
        id: randomUUID(),
        url: item.repository_url,
        connection_status: 'ok',
        run_instructions: item.run_instructions ?? null,
        run_instructions_status:
          item.run_instructions_status ?? RunInstructionsStatus.unknown,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    db.insert(issueRepositories)
      .values({
        id: item.id,
        issue_id: issueId,
        repository_url: item.repository_url,
        branch_name: item.base_branch,
        create_mr: item.create_mr === true,
        bootstrap_enabled: item.bootstrap_enabled !== false,
        dev_server: item.dev_server === true,
        run_instructions: item.run_instructions ?? null,
        run_instructions_status:
          item.run_instructions_status ?? RunInstructionsStatus.unknown,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
  }
  return { db, issueId };
}

function progressRows(
  events: SSEEvent[],
  step: string,
  status: WorkspaceProgressStatus,
): Record<string, unknown>[] {
  return events
    .filter((event) => event.type === 'workspace_progress')
    .map((event) => JSON.parse(event.data as string) as Record<string, unknown>)
    .filter((data) => data.step === step && data.status === status)
    .map((data) => ({
      repo: data.repo,
      message: data.message,
      status: data.status,
    }));
}

function devopsRows(db: Db, issueId: string) {
  return db
    .select({
      status: stepRuns.status,
      step: stepRuns.step,
      context: stepRuns.context,
      attempt: stepRuns.attempt,
    })
    .from(stepRuns)
    .where(eq(stepRuns.issue_id, issueId))
    .all()
    .filter((row) => row.step === PipelineStep.devops);
}

function makeDeps(
  workspaceRoot: string,
  git = new FakeGitService(),
): {
  deps: PrepareIssueWorkspaceDeps;
  devopsCalls: string[];
  sse: InMemorySseHub;
} {
  const devopsCalls: string[] = [];
  const sse = new InMemorySseHub();
  const deps: PrepareIssueWorkspaceDeps = {
    container: new FakeContainerController(),
    git,
    sse,
    local: true,
    workspaceRoot,
    devopsFactory: () => ({
      async runDevOps(
        _dir: string,
        repoUrl: string,
      ): Promise<DevOpsResult> {
        devopsCalls.push(repoUrl);
        return { success: true, instructions: '# Run' };
      },
    }),
  };
  return { deps, devopsCalls, sse };
}

function ready(dir: string): Checkout {
  return { state: CheckoutState.ready, dir };
}

const BUILD = { repository_url: CLIENTS };
const REFERENCE = { repository_url: CLIENTS, bootstrap_enabled: false };

class NestedPathGitService extends FakeGitService {
  constructor(
    private readonly workspace: string,
    private readonly nestedUrl: string,
    private readonly nestedDir: string,
  ) {
    super();
  }

  async prepare(input: GitPrepareInput): Promise<GitPrepareResult> {
    this.prepares.push(input);
    return {
      repoWorkspaces: input.repositories.map((repo) => ({
        repoUrl: repo.repository_url,
        path:
          repo.repository_url === this.nestedUrl
            ? join(this.workspace, this.nestedDir)
            : `${input.workspacePath}/${repoName(repo.repository_url)}`,
        branch: repo.base_branch,
      })),
    };
  }
}

describe('findCheckoutFor', () => {
  it('каноническая папка доверяется по имени', () => {
    const root = tempRoot();
    const canonical = join(root, 'clients');
    mkdirSync(join(canonical, '.git'), { recursive: true });

    expect(findCheckoutFor(root, BUILD)).toEqual(ready(canonical));
  });

  it('клон под другим именем узнаётся по remote.origin.url', () => {
    const root = tempRoot();
    const nested = checkoutOf(join(root, 'reference'), 'bw-clients', CLIENTS);

    expect(findCheckoutFor(root, BUILD)).toEqual(ready(nested));
  });

  it('чужой checkout под другим именем не принимается', () => {
    const root = tempRoot();
    checkoutOf(join(root, 'reference'), 'bw-clients', 'https://github.com/other/clients.git');

    expect(findCheckoutFor(root, BUILD)).toEqual({
      state: CheckoutState.absent,
      dir: null,
    });
  });

  it('пустая папка без клона даёт absent', () => {
    const root = tempRoot();
    mkdirSync(join(root, 'notes'), { recursive: true });

    expect(findCheckoutFor(root, BUILD)).toEqual({
      state: CheckoutState.absent,
      dir: null,
    });
  });

  it('bare-клон под другим именем тоже узнаётся', () => {
    const root = tempRoot();
    const bare = join(root, 'reference', 'clients-bare');
    mkdirSync(join(bare, 'objects'), { recursive: true });
    writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(bare, 'config'), `[remote "origin"]\n\turl = ${CLIENTS}\n`);

    expect(findCheckoutFor(root, REFERENCE)).toEqual(ready(bare));
  });

  it('shallow и blobless годятся reference-строке, но не рабочей', () => {
    const shallowRoot = tempRoot();
    const shallow = checkoutOf(
      shallowRoot,
      'reference/bw-shallow',
      CLIENTS,
      'shallow',
    );

    expect(findCheckoutFor(shallowRoot, REFERENCE)).toEqual(ready(shallow));
    expect(findCheckoutFor(shallowRoot, BUILD)).toEqual({
      state: CheckoutState.incomplete,
      dir: shallow,
    });

    rmSync(join(shallow, '.git', 'shallow'), { force: true });

    expect(findCheckoutFor(shallowRoot, BUILD)).toEqual(ready(shallow));

    const partialRoot = tempRoot();
    const partial = checkoutOf(
      partialRoot,
      'reference/bw-partial',
      CLIENTS,
      'partial',
    );

    expect(findCheckoutFor(partialRoot, REFERENCE)).toEqual(ready(partial));
    expect(findCheckoutFor(partialRoot, BUILD)).toEqual({
      state: CheckoutState.incomplete,
      dir: partial,
    });
  });

  it('promisor без фильтра тоже считается неполнотой', () => {
    const root = tempRoot();
    const dir = join(root, 'clients');
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(
      join(dir, '.git', 'config'),
      `[remote "origin"]\n\turl = ${CLIENTS}\n\tpromisor = true\n`,
    );

    expect(findCheckoutFor(root, BUILD)).toEqual({
      state: CheckoutState.incomplete,
      dir,
    });
  });

  it('канонический shallow не отдаётся рабочей строке', () => {
    const root = tempRoot();
    const canonical = checkoutOf(root, 'clients', CLIENTS, 'shallow');

    expect(findCheckoutFor(root, BUILD)).toEqual({
      state: CheckoutState.incomplete,
      dir: canonical,
    });
    expect(findCheckoutFor(root, REFERENCE)).toEqual(ready(canonical));
  });

  it('полный клон под другим именем спасает рабочую строку при каноне в shallow', () => {
    const root = tempRoot();
    checkoutOf(root, 'clients', CLIENTS, 'shallow');
    const nested = checkoutOf(join(root, 'reference'), 'bw-clients', CLIENTS);

    expect(findCheckoutFor(root, BUILD)).toEqual(ready(nested));
  });

  it('одна папка на два запроса: полный клон годится обеим строкам', () => {
    const root = tempRoot();
    const dir = checkoutOf(root, 'clients', CLIENTS);

    expect(findCheckoutFor(root, BUILD)).toEqual(ready(dir));
    expect(findCheckoutFor(root, REFERENCE)).toEqual(ready(dir));
  });
});

describe('prepareRepos — узнаёт существующий checkout', () => {
  function ctxWithoutTransfer(): {
    ctx: GitContext;
    calls: string[][];
    gitCalls: string[][];
  } {
    const calls: string[][] = [];
    const gitCalls: string[][] = [];
    const ctx: GitContext = {
      exec: (() => undefined) as unknown as GitContext['exec'],
      timeoutMs: 1_000,
      transferTimeoutMs: 1_000,
      async git(args: string[]): Promise<string> {
        gitCalls.push(args);
        if (args[2] === 'config' && args[3] === '--unset') {
          unsetConfigField(args[1], args[4]);
        }
        return '';
      },
      async transfer(args: string[]): Promise<string> {
        calls.push(args);
        if (args.includes('--unshallow')) {
          rmSync(join(args[1], '.git', 'shallow'), { force: true });
        }
        return '';
      },
    };
    return { ctx, calls, gitCalls };
  }

  function inputFor(
    workspacePath: string,
    rows: RepoToPrepare[] = [{ ...CLIENTS_ROW }],
  ): GitPrepareInput {
    return {
      repositories: rows,
      workspacePath,
      onRepoProgress: (_url: string, _status: WorkspaceProgressStatus) =>
        undefined,
    };
  }

  it('не клонирует репозиторий, найденный под другим именем', async () => {
    const root = tempRoot();
    const nested = checkoutOf(join(root, 'reference'), 'bw-clients', CLIENTS);
    const { ctx, calls } = ctxWithoutTransfer();

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root),
    );

    expect(calls).toHaveLength(0);
    expect(result.repoWorkspaces).toEqual([
      { repoUrl: CLIENTS, path: nested, branch: 'main' },
    ]);
  });

  it('узнанный checkout получает core.longpaths и снимает index.lock', async () => {
    const root = tempRoot();
    const nested = checkoutOf(join(root, 'reference'), 'bw-clients', CLIENTS);
    const lock = join(nested, '.git', 'index.lock');
    writeFileSync(lock, 'обрывок предыдущего шага');
    const { ctx, calls, gitCalls } = ctxWithoutTransfer();

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root),
    );

    expect(calls).toHaveLength(0);
    expect(result.repoWorkspaces[0].path).toBe(nested);
    expect(gitCalls).toContainEqual([
      '-C',
      nested,
      'config',
      'core.longpaths',
      'true',
    ]);
    expect(existsSync(lock)).toBe(false);
  });

  it('reference-строке shallow-клон достаточно, переноса нет', async () => {
    const root = tempRoot();
    const shallow = checkoutOf(
      join(root, 'reference'),
      'bw-clients',
      CLIENTS,
      'shallow',
    );
    const { ctx, calls } = ctxWithoutTransfer();

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root, [{ repository_url: CLIENTS, base_branch: 'main', bootstrap_enabled: false }]),
    );

    expect(calls).toHaveLength(0);
    expect(result.repoWorkspaces[0].path).toBe(shallow);
  });

  it('рабочей строке shallow не годится: идёт перенос канона', async () => {
    const root = tempRoot();
    const nested = checkoutOf(
      join(root, 'reference'),
      'bw-clients',
      CLIENTS,
      'shallow',
    );
    const { ctx, calls } = ctxWithoutTransfer();

    const cloned = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root),
    );

    expect(calls.some((args) => args.includes('--bare'))).toBe(true);
    expect(cloned.repoWorkspaces[0].path).toBe(join(root, 'clients'));
    expect(existsSync(join(nested, '.git', 'shallow'))).toBe(true);
  });

  it('канонический shallow дополняется на месте, а не перекладывается', async () => {
    const root = tempRoot();
    const canonical = checkoutOf(root, 'clients', CLIENTS, 'shallow');
    const { ctx, calls, gitCalls } = ctxWithoutTransfer();

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root),
    );

    expect(calls).toEqual([['-C', canonical, 'fetch', '--unshallow', 'origin']]);
    expect(gitCalls).toContainEqual([
      '-C',
      canonical,
      'remote',
      'set-url',
      'origin',
      CLIENTS,
    ]);
    expect(result.repoWorkspaces).toEqual([
      { repoUrl: CLIENTS, path: canonical, branch: 'main' },
    ]);
  });

  it('blobless-канон: фильтр снят, затем fetch --refetch', async () => {
    const root = tempRoot();
    const canonical = checkoutOf(root, 'clients', CLIENTS, 'partial');
    const { ctx, calls, gitCalls } = ctxWithoutTransfer();

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root),
    );

    expect(gitCalls).toContainEqual([
      '-C',
      canonical,
      'config',
      '--unset',
      'remote.origin.partialclonefilter',
    ]);
    expect(calls).toEqual([['-C', canonical, 'fetch', '--refetch', 'origin']]);
    expect(result.repoWorkspaces[0].path).toBe(canonical);
  });

  it('неполный клон после переноса — ошибка, а не рабочая папка', async () => {
    const root = tempRoot();
    const canonical = checkoutOf(root, 'clients', CLIENTS, 'shallow');
    const { ctx } = ctxWithoutTransfer();
    const stubborn: GitContext = {
      ...ctx,
      transfer: async (args: string[]) => {
        const out = await ctx.transfer(args);
        writeFileSync(join(canonical, '.git', 'shallow'), '534caad\n');
        return out;
      },
    };

    await expect(
      prepareRepos(stubborn, join(root, 'originals'), inputFor(root)),
    ).rejects.toThrow(/полный клон не получен: clients/);
  });

  it('канонический полный клон остаётся пропущенным', async () => {
    const root = tempRoot();
    const canonical = checkoutOf(root, 'clients', CLIENTS);
    const { ctx, calls } = ctxWithoutTransfer();

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(root),
    );

    expect(calls).toHaveLength(0);
    expect(result.repoWorkspaces[0].path).toBe(canonical);
  });
});

describe('prepareIssueWorkspace — devops только вместе с агентом', () => {
  it('свежие инструкции и готовые клоны: ни clone, ни devops-строки', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
    ];
    const { db, issueId } = seededDb(repos);
    const workspace = join(root, issueId);
    const ext = checkoutOf(workspace, 'ext', EXT);
    writeFileSync(join(ext, RUN_INSTRUCTIONS_FILE), '# Run\n');
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    const workspaces = await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(0);
    expect(devopsCalls).toHaveLength(0);
    expect(devopsRows(db, issueId)).toHaveLength(0);
    expect(workspaces).toEqual([
      { repoUrl: EXT, path: ext, branch: 'main' },
    ]);
  });

  it('репозиторий вне канонической папки не зовёт devops и не клонируется', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-bench', BENCH, { bootstrap_enabled: false }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const workspace = join(root, issueId);
    const ext = checkoutOf(workspace, 'ext', EXT);
    writeFileSync(join(ext, RUN_INSTRUCTIONS_FILE), '# Run\n');
    checkoutOf(workspace, 'bench', BENCH);
    const reference = checkoutOf(
      join(workspace, 'reference'),
      'bw-clients',
      CLIENTS,
    );
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    const workspaces = await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(0);
    expect(devopsCalls).toHaveLength(0);
    expect(devopsRows(db, issueId)).toHaveLength(0);
    expect(workspaces).toEqual([
      { repoUrl: EXT, path: ext, branch: 'main' },
      { repoUrl: BENCH, path: join(workspace, 'bench'), branch: 'main' },
      { repoUrl: CLIENTS, path: reference, branch: 'main' },
    ]);
    expect(existsSync(join(reference, '.git', 'config'))).toBe(true);
  });

  it('shallow-клон reference-репы достаточен: ни переноса, ни devops', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const workspace = join(root, issueId);
    const ext = checkoutOf(workspace, 'ext', EXT);
    writeFileSync(join(ext, RUN_INSTRUCTIONS_FILE), '# Run\n');
    const shallow = checkoutOf(
      workspace,
      'reference/bw-clients',
      CLIENTS,
      'shallow',
    );
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    const workspaces = await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(0);
    expect(devopsCalls).toHaveLength(0);
    expect(devopsRows(db, issueId)).toHaveLength(0);
    expect(workspaces[1]).toEqual({
      repoUrl: CLIENTS,
      path: shallow,
      branch: 'main',
    });
    expect(existsSync(join(shallow, '.git', 'shallow'))).toBe(true);
  });

  it('shallow-клон не годится репе, которую строят: перенос канона и devops', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const workspace = join(root, issueId);
    const extShallow = checkoutOf(workspace, 'reference/ext-nest', EXT, 'shallow');
    writeFileSync(join(extShallow, RUN_INSTRUCTIONS_FILE), '# Run\n');
    checkoutOf(workspace, 'reference/bw-clients', CLIENTS, 'partial');
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(1);
    expect(git.prepares[0].repositories).toEqual([
      expect.objectContaining({
        repository_url: EXT,
        bootstrap_enabled: true,
      }),
      expect.objectContaining({
        repository_url: CLIENTS,
        bootstrap_enabled: false,
      }),
    ]);
    expect(devopsCalls).toEqual([EXT]);
    expect(existsSync(join(extShallow, RUN_INSTRUCTIONS_FILE))).toBe(true);
  });

  it('create_mr без bootstrap тоже требует полный клон', async () => {
    const root = tempRoot();
    const repos = [repo('ir-ext', EXT, { bootstrap_enabled: false, create_mr: true })];
    const { db, issueId } = seededDb(repos);
    checkoutOf(join(root, issueId), 'reference/ext-nest', EXT, 'shallow');
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(1);
    expect(git.prepares[0].repositories).toEqual([
      expect.objectContaining({
        repository_url: EXT,
        bootstrap_enabled: false,
        create_mr: true,
      }),
    ]);
    expect(devopsCalls).toHaveLength(0);
  });

  it('docker-режим сохраняет вложенный путь репозитория в контейнерном пути', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const workspace = join(root, issueId);
    const ext = checkoutOf(workspace, 'ext', EXT);
    writeFileSync(join(ext, RUN_INSTRUCTIONS_FILE), '# Run\n');
    checkoutOf(workspace, 'reference/bw-clients', CLIENTS);
    const { deps } = makeDeps(root);
    deps.local = false;

    const workspaces = await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(workspaces).toEqual([
      { repoUrl: EXT, path: `/workspaces/${issueId}/ext`, branch: 'main' },
      {
        repoUrl: CLIENTS,
        path: `/workspaces/${issueId}/reference/bw-clients`,
        branch: 'main',
      },
    ]);
  });

  it('клон отсутствует — prepare и devops идут как раньше', async () => {
    const root = tempRoot();
    const repos = [repo('ir-ext', EXT)];
    const { db, issueId } = seededDb(repos);
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(1);
    expect(devopsCalls).toEqual([EXT]);
    expect(devopsRows(db, issueId)).toEqual([
      {
        status: StepRunStatus.success,
        step: PipelineStep.devops,
        context: 'post-prepare',
        attempt: 1,
      },
    ]);
    expect(isDevopsRunActive(issueId)).toBe(false);
  });

  it('статус generated без файла на диске не считается свежим', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Старое',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
    ];
    const { db, issueId } = seededDb(repos);
    mkdirSync(join(root, issueId, 'ext'), { recursive: true });
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(1);
    expect(devopsCalls).toEqual([EXT]);
  });

  it('dev server без devops: ошибка в прогрессе и в готовой devops-строке', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        dev_server: true,
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const ext = checkoutOf(join(root, issueId), 'ext', EXT);
    writeFileSync(join(ext, RUN_INSTRUCTIONS_FILE), '# Run\n');
    const git = new FakeGitService();
    const { deps, devopsCalls, sse } = makeDeps(root, git);
    const events: SSEEvent[] = [];
    sse.subscribeByIssue(issueId, (event) => events.push(event));
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      await prepareIssueWorkspace(db, deps, {
        issueId,
        iterationId: randomUUID(),
        repositories: repos,
      });

      expect(git.prepares).toHaveLength(1);
      expect(devopsCalls).toHaveLength(0);
      expect(devopsRows(db, issueId)).toEqual([
        {
          status: StepRunStatus.failed,
          step: PipelineStep.devops,
          context: 'post-prepare',
          attempt: 1,
        },
      ]);
      const progress = events
        .filter((event) => event.type === 'workspace_progress')
        .map((event) => JSON.parse(event.data as string) as Record<string, unknown>);
      expect(progress).toContainEqual({
        step: WorkspaceProgressStep.dev_server,
        status: WorkspaceProgressStatus.error,
        message: expect.stringContaining('DEV_SERVER.sh'),
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('проблема dev server называет репозиторий, а не путь, и остаётся в базе', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        dev_server: true,
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const workspace = join(root, issueId);
    const nested = checkoutOf(workspace, 'reference/ext-nest', EXT);
    writeFileSync(join(nested, RUN_INSTRUCTIONS_FILE), '# Run\n');
    const git = new NestedPathGitService(workspace, EXT, 'reference/ext-nest');
    const { deps } = makeDeps(root, git);

    await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    const runs = db
      .select({
        status: stepRuns.status,
        context: stepRuns.context,
        feedback: stepRuns.feedback,
      })
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .all();
    expect(runs).toEqual([
      {
        status: StepRunStatus.failed,
        context: 'post-prepare',
        feedback: 'dev server не запущен: нет ext/DEV_SERVER.sh',
      },
    ]);
  });

  it('сбой подготовки снимает claim, повторный прогон возможен', async () => {
    const root = tempRoot();
    const repos = [repo('ir-ext', EXT)];
    const { db, issueId } = seededDb(repos);
    const git = new FakeGitService();
    git.failNextWith(new Error('clone refused'));
    const { deps } = makeDeps(root, git);
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    try {
      await expect(
        prepareIssueWorkspace(db, deps, {
          issueId,
          iterationId: randomUUID(),
          repositories: repos,
        }),
      ).rejects.toThrow('clone refused');
      expect(isWorkspacePreparing(issueId)).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('ручной прогон открыл сессию во время клона: prepare не заводит второго агента', async () => {
    const root = tempRoot();
    const repos = [repo('ir-ext', EXT)];
    const { db, issueId } = seededDb(repos);
    const git = new FakeGitService();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = git.prepare.bind(git);
    git.prepare = async (input) => {
      await gate;
      return base(input);
    };
    const { deps, devopsCalls, sse } = makeDeps(root, git);
    const events: SSEEvent[] = [];
    sse.subscribeByIssue(issueId, (event) => events.push(event));
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    let manual: DevopsSessionHandle | null = null;

    try {
      const preparing = prepareIssueWorkspace(db, deps, {
        issueId,
        iterationId: randomUUID(),
        repositories: repos,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(isWorkspacePreparing(issueId)).toBe(true);
      expect(isDevopsRunActive(issueId)).toBe(false);

      manual = await startDevopsSession(db, deps, {
        issueId,
        sessionId: SessionAddress.forIssueRun(
          issueId,
          IssueRunKind.devops,
        ).toString(),
        context: 'manual',
        enabled: true,
      });

      release();
      await preparing;

      expect(devopsCalls).toEqual([]);
      expect(isDevopsRunActive(issueId)).toBe(true);
      expect(devopsRows(db, issueId)).toEqual([
        {
          status: StepRunStatus.running,
          step: PipelineStep.devops,
          context: 'manual',
          attempt: 1,
        },
      ]);
      expect(
        progressRows(events, PipelineStep.devops, WorkspaceProgressStatus.warning),
      ).toEqual([
        {
          repo: 'ext',
          message: 'пропущен',
          status: WorkspaceProgressStatus.warning,
        },
      ]);
    } finally {
      await finishDevopsSession(db, deps, manual, {
        issueId,
        status: StepRunStatus.success,
        summary: 'manual run closed',
      });
      errorSpy.mockRestore();
    }
    expect(isDevopsRunActive(issueId)).toBe(false);
  });

  it('bootstrap-выключенный клон не будит devops для свежих репозиториев', async () => {
    const root = tempRoot();
    const repos = [
      repo('ir-ext', EXT, {
        run_instructions: '# Run',
        run_instructions_status: RunInstructionsStatus.generated,
      }),
      repo('ir-clients', CLIENTS, { bootstrap_enabled: false }),
    ];
    const { db, issueId } = seededDb(repos);
    const ext = checkoutOf(join(root, issueId), 'ext', EXT);
    writeFileSync(join(ext, RUN_INSTRUCTIONS_FILE), '# Run\n');
    const git = new FakeGitService();
    const { deps, devopsCalls } = makeDeps(root, git);

    await prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    expect(git.prepares).toHaveLength(1);
    expect(devopsCalls).toHaveLength(0);
    expect(devopsRows(db, issueId)).toHaveLength(0);
  });

  it('пока идёт клон, running-строки devops нет и повтор не блокируется', async () => {
    const root = tempRoot();
    const repos = [repo('ir-ext', EXT)];
    const { db, issueId } = seededDb(repos);
    const git = new FakeGitService();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = git.prepare.bind(git);
    let entered = false;
    git.prepare = async (input) => {
      entered = true;
      await gate;
      return base(input);
    };
    const { deps, devopsCalls } = makeDeps(root, git);

    const preparing = prepareIssueWorkspace(db, deps, {
      issueId,
      iterationId: randomUUID(),
      repositories: repos,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(entered).toBe(true);
    expect(devopsRows(db, issueId)).toHaveLength(0);
    expect(isDevopsRunActive(issueId)).toBe(false);
    expect(isWorkspacePreparing(issueId)).toBe(true);

    release();
    await preparing;
    expect(isWorkspacePreparing(issueId)).toBe(false);

    expect(devopsCalls).toEqual([EXT]);
    expect(devopsRows(db, issueId).map((row) => row.status)).toEqual([
      StepRunStatus.success,
    ]);
  });
});
