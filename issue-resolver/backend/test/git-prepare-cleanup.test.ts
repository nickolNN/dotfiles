import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStatus } from '@issue-resolver/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issueRepositories, issues } from '../src/db/schema';
import type { GitContext } from '../src/git/exec';
import { prepareRepos } from '../src/git/prepare';
import { gitCachePath } from '../src/git/paths';
import type { GitPrepareInput, RepoToPrepare } from '../src/git/types';
import { toIssue } from '../src/issues/mapper';

const NOW = '2026-06-01T00:00:00.000Z';
const REPO = 'https://git.example.com/acme/alpha.git';
const CLONE_ERROR = 'clone refused';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-prepare-cleanup-'));
  roots.push(root);
  return root;
}

function inputFor(
  workspacePath: string,
  rows: RepoToPrepare[] = [
    { repository_url: REPO, base_branch: 'main' },
  ],
): GitPrepareInput {
  return {
    repositories: rows,
    workspacePath,
    onRepoProgress: () => undefined,
  };
}

interface TransferOptions {
  failAt?: 'bare' | 'clone' | 'pull';
  afterClone?: (repoPath: string) => void;
}

function fakeTransfer(options: TransferOptions = {}) {
  const calls: string[][] = [];
  const ctx: GitContext = {
    exec: (() => undefined) as unknown as GitContext['exec'],
    timeoutMs: 1_000,
    transferTimeoutMs: 1_000,
    git: async () => '',
    async transfer(args: string[]): Promise<string> {
      calls.push(args);
      const cachePath = args[3];
      const repoPath = args[4];
      if (args[1] === '--bare') {
        mkdirSync(cachePath, { recursive: true });
        if (options.failAt === 'bare') throw new Error(CLONE_ERROR);
        return '';
      }
      if (args[1] === '--branch') {
        if (options.failAt === 'clone') throw new Error(CLONE_ERROR);
        mkdirSync(join(repoPath, '.git'), { recursive: true });
        options.afterClone?.(repoPath);
        return '';
      }
      if (options.failAt === 'pull') throw new Error(CLONE_ERROR);
      return '';
    },
  };
  return { ctx, calls };
}

describe('prepareRepos — не оставляет труп клона', () => {
  it('клон упал после появления .git — целевого каталога нет, ошибка переноса та же', async () => {
    const root = makeRoot();
    const workspacePath = join(root, 'ws');
    const { ctx } = fakeTransfer({ failAt: 'pull' });
    const git = { ...ctx, transfer: async (args: string[]) => {
      if (args[1] === '--branch') {
        mkdirSync(join(args[4], '.git'), { recursive: true });
        throw new Error(CLONE_ERROR);
      }
      return ctx.transfer(args);
    } };

    await expect(
      prepareRepos(git, join(root, 'originals'), inputFor(workspacePath)),
    ).rejects.toThrow(CLONE_ERROR);

    expect(existsSync(join(workspacePath, 'alpha'))).toBe(false);
  });

  it('не удалён существующий непустой каталог без .git', async () => {
    const root = makeRoot();
    const workspacePath = join(root, 'ws');
    const repoPath = join(workspacePath, 'alpha');
    mkdirSync(repoPath, { recursive: true });
    writeFileSync(join(repoPath, 'notes.txt'), 'ручной файл');

    const { ctx, calls } = fakeTransfer({ failAt: 'clone' });

    await expect(
      prepareRepos(ctx, join(root, 'originals'), inputFor(workspacePath)),
    ).rejects.toThrow(CLONE_ERROR);

    expect(calls.some((args) => args[1] === '--branch')).toBe(true);
    expect(existsSync(join(repoPath, 'notes.txt'))).toBe(true);
  });

  it('готовый чекаут не трогается и не переносится заново', async () => {
    const root = makeRoot();
    const workspacePath = join(root, 'ws');
    mkdirSync(join(workspacePath, 'alpha', '.git'), { recursive: true });

    const { ctx, calls } = fakeTransfer({ failAt: 'clone' });

    const result = await prepareRepos(
      ctx,
      join(root, 'originals'),
      inputFor(workspacePath),
    );

    expect(calls).toEqual([]);
    expect(result.repoWorkspaces).toEqual([
      { repoUrl: REPO, path: join(workspacePath, 'alpha'), branch: 'main' },
    ]);
    expect(existsSync(join(workspacePath, 'alpha', '.git'))).toBe(true);
  });

  it('родительский каталог рабочего пространства переживает неудачу', async () => {
    const root = makeRoot();
    const workspacePath = join(root, 'ws');
    const { ctx } = fakeTransfer({ failAt: 'clone' });

    await expect(
      prepareRepos(ctx, join(root, 'originals'), inputFor(workspacePath)),
    ).rejects.toThrow(CLONE_ERROR);

    expect(existsSync(workspacePath)).toBe(true);
    expect(existsSync(join(workspacePath, 'alpha'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'ошибка переноса сообщается, даже если каталог не удалить',
    async () => {
      const root = makeRoot();
      const workspacePath = join(root, 'ws');
      const { ctx } = fakeTransfer({
        failAt: 'pull',
        afterClone: (repoPath) => {
          writeFileSync(join(repoPath, 'partial.txt'), 'x');
          chmodSync(repoPath, 0o500);
        },
      });

      await expect(
        prepareRepos(ctx, join(root, 'originals'), inputFor(workspacePath)),
      ).rejects.toThrow(CLONE_ERROR);

      expect(existsSync(join(workspacePath, 'alpha', '.git'))).toBe(true);
      chmodSync(join(workspacePath, 'alpha'), 0o700);
    },
  );

  it('чистка не выходит за пределы цели: битый кэш остаётся, цели нет', async () => {
    const root = makeRoot();
    const workspacePath = join(root, 'ws');
    const originalsRoot = join(root, 'originals');
    const { ctx } = fakeTransfer({ failAt: 'bare' });

    await expect(
      prepareRepos(ctx, originalsRoot, inputFor(workspacePath)),
    ).rejects.toThrow(CLONE_ERROR);

    expect(existsSync(join(workspacePath, 'alpha'))).toBe(false);
    expect(existsSync(gitCachePath(originalsRoot, REPO))).toBe(true);
  });
});

describe('S и его следствие для флага и ремонта', () => {
  function seed(db: Db, issueId: string): void {
    db.insert(issues)
      .values({
        id: issueId,
        title: 'Неудачный перенос',
        jira_issue_url: null,
        pipeline_steps: ['resolve'],
        container_name: null,
        status: TaskStatus.completed,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    db.insert(issueRepositories)
      .values({
        id: randomUUID(),
        issue_id: issueId,
        repository_url: REPO,
        branch_name: 'main',
        create_mr: false,
        bootstrap_enabled: true,
        dev_server: false,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
  }

  it('после неудачного переноса workspace_missing снова true, а repair зовёт клон заново', async () => {
    const root = makeRoot();
    const db = createDb(':memory:');
    const issueId = randomUUID();
    seed(db, issueId);
    const workspacePath = join(root, issueId);
    const originalsRoot = join(root, 'originals');

    const failing = fakeTransfer({ failAt: 'pull' });
    const broken: GitContext = {
      ...failing.ctx,
      transfer: async (args: string[]) => {
        if (args[1] === '--branch') {
          mkdirSync(join(args[4], '.git'), { recursive: true });
          throw new Error(CLONE_ERROR);
        }
        return failing.ctx.transfer(args);
      },
    };
    await expect(
      prepareRepos(broken, originalsRoot, inputFor(workspacePath)),
    ).rejects.toThrow(CLONE_ERROR);

    const row = db.select().from(issues).where(eq(issues.id, issueId)).get()!;
    expect(toIssue(db, row, root).workspace_missing).toBe(true);

    const retry = fakeTransfer();
    const result = await prepareRepos(
      retry.ctx,
      originalsRoot,
      inputFor(workspacePath),
    );

    expect(
      retry.calls.some(
        (args) => args[1] === '--branch' && args[4] === join(workspacePath, 'alpha'),
      ),
    ).toBe(true);
    expect(result.repoWorkspaces).toHaveLength(1);
    expect(toIssue(db, row, root).workspace_missing).toBe(false);
  });
});
