import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_HEARTBEAT_MS, WorkspaceProgressStatus } from '@issue-resolver/shared';
import {
  detectInstallCommand,
  extractPort,
  GitCliService,
  gitCachePath,
  gitCloneTimeoutMs,
  gitTimeoutMs,
  parseRunCommand,
  type GitExecFile,
  type GitExecOptions,
} from '../src/git/service';

function killedGitError(message: string): Error {
  return Object.assign(new Error(message), { killed: true, signal: 'SIGTERM' });
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('gitTimeoutMs', () => {
  it('читает GIT_TIMEOUT_MS, иначе default 300000', () => {
    const previous = process.env.GIT_TIMEOUT_MS;
    try {
      delete process.env.GIT_TIMEOUT_MS;
      expect(gitTimeoutMs()).toBe(300_000);

      process.env.GIT_TIMEOUT_MS = '1500';
      expect(gitTimeoutMs()).toBe(1500);

      process.env.GIT_TIMEOUT_MS = 'not-a-number';
      expect(gitTimeoutMs()).toBe(300_000);
    } finally {
      if (previous === undefined) delete process.env.GIT_TIMEOUT_MS;
      else process.env.GIT_TIMEOUT_MS = previous;
    }
  });
});

describe('GitCliService — таймаут git', () => {
  it('передаёт timeout и падает понятной ошибкой при зависании clone', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ir-ws-'));
    tempDirs.push(workspace);
    const seen: GitExecOptions[] = [];
    const exec: GitExecFile = (_file, _args, options) => {
      seen.push(options);
      return new Promise((_resolve, reject) => {
        setTimeout(() => {
          reject(
            Object.assign(new Error('Command failed: git clone'), {
              killed: true,
              signal: 'SIGTERM',
            }),
          );
        }, options.timeout);
      });
    };
    const service = new GitCliService(
      path.join(workspace, 'originals'),
      exec,
      40,
      30_000,
      40,
    );

    await expect(
      service.prepare({
        repositories: [
          { repository_url: 'https://example.com/hang.git', base_branch: 'main' },
        ],
        workspacePath: workspace,
      }),
    ).rejects.toThrow(/timed out after 40ms/);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].timeout).toBe(40);
  });

  it('таймаут fetch при тёплом кэше глушится и не рушит prepare', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ir-ws-'));
    tempDirs.push(workspace);
    const originalsRoot = path.join(workspace, 'originals');
    const repoUrl = 'https://example.com/cached.git';
    await mkdir(gitCachePath(originalsRoot, repoUrl), { recursive: true });

    const exec: GitExecFile = (_file, args, options) => {
      if (args.includes('fetch')) {
        return new Promise((_resolve, reject) => {
          setTimeout(
            () =>
              reject(
                Object.assign(new Error('fetch timed out'), { killed: true }),
              ),
            options.timeout,
          );
        });
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(originalsRoot, exec, 20, 30_000, 20);

    const result = await service.prepare({
      repositories: [{ repository_url: repoUrl, base_branch: 'main' }],
      workspacePath: workspace,
    });

    expect(result.repoWorkspaces).toHaveLength(1);
    expect(result.repoWorkspaces[0].path).toBe(path.join(workspace, 'cached'));
  });
});

describe('GitCliService — таймаут переносов', () => {
  const savedClone = process.env.GIT_CLONE_TIMEOUT_MS;
  const savedShort = process.env.GIT_TIMEOUT_MS;

  afterEach(() => {
    if (savedClone === undefined) delete process.env.GIT_CLONE_TIMEOUT_MS;
    else process.env.GIT_CLONE_TIMEOUT_MS = savedClone;
    if (savedShort === undefined) delete process.env.GIT_TIMEOUT_MS;
    else process.env.GIT_TIMEOUT_MS = savedShort;
  });

  it('gitCloneTimeoutMs читает GIT_CLONE_TIMEOUT_MS, иначе default 1800000', () => {
    delete process.env.GIT_CLONE_TIMEOUT_MS;
    expect(gitCloneTimeoutMs()).toBe(1_800_000);

    process.env.GIT_CLONE_TIMEOUT_MS = '2500';
    expect(gitCloneTimeoutMs()).toBe(2500);

    process.env.GIT_CLONE_TIMEOUT_MS = 'not-a-number';
    expect(gitCloneTimeoutMs()).toBe(1_800_000);

    process.env.GIT_CLONE_TIMEOUT_MS = '0';
    expect(gitCloneTimeoutMs()).toBe(1_800_000);
  });

  it('дефолт коротких операций остаётся 300000 после появления переносов', () => {
    delete process.env.GIT_TIMEOUT_MS;
    expect(gitTimeoutMs()).toBe(300_000);
  });

  it('clone --bare идёт на GIT_CLONE_TIMEOUT_MS и называет его в ошибке', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ir-xfer-'));
    tempDirs.push(workspace);
    delete process.env.GIT_CLONE_TIMEOUT_MS;
    delete process.env.GIT_TIMEOUT_MS;
    const seen: { args: string[]; timeout: number }[] = [];
    const exec: GitExecFile = async (_file, args, options) => {
      seen.push({ args, timeout: options.timeout });
      throw killedGitError('Command failed: git clone --bare');
    };
    const service = new GitCliService(path.join(workspace, 'originals'), exec);

    await expect(
      service.prepare({
        repositories: [
          { repository_url: 'https://example.com/clients.git', base_branch: 'main' },
        ],
        workspacePath: workspace,
      }),
    ).rejects.toThrow(
      /timed out after 1800000ms \(signal SIGTERM\) — увеличить таймаут: GIT_CLONE_TIMEOUT_MS/,
    );
    expect(seen[0].args.slice(0, 2)).toEqual(['clone', '--bare']);
    expect(seen[0].timeout).toBe(1_800_000);
  });

  it('fetch, clone --branch и pull — переносы, remote set-url и config — короткие', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ir-xfer-'));
    tempDirs.push(workspace);
    const originalsRoot = path.join(workspace, 'originals');
    const repoUrl = 'https://example.com/clients.git';
    await mkdir(gitCachePath(originalsRoot, repoUrl), { recursive: true });

    const seen: { args: string[]; timeout: number }[] = [];
    const exec: GitExecFile = async (_file, args, options) => {
      seen.push({ args, timeout: options.timeout });
      if (args.includes('pull')) throw killedGitError('Command failed: git pull');
      return { stdout: '', stderr: '' };
    };
    const service = new GitCliService(
      originalsRoot,
      exec,
      300_000,
      30_000,
      900_000,
    );

    await expect(
      service.prepare({
        repositories: [{ repository_url: repoUrl, base_branch: 'main' }],
        workspacePath: workspace,
      }),
    ).rejects.toThrow(/timed out after 900000ms/);

    const timeoutsOf = (needle: string): number[] =>
      seen
        .filter((call) => call.args.includes(needle))
        .map((call) => call.timeout);
    expect(timeoutsOf('fetch')).toEqual([900_000]);
    expect(timeoutsOf('--branch')).toEqual([900_000]);
    expect(timeoutsOf('pull')).toEqual([900_000]);
    expect(timeoutsOf('remote')).toEqual([300_000]);
    expect(timeoutsOf('config')).toEqual([300_000]);
  });

  it('зависшая короткая команда по-прежнему советует GIT_TIMEOUT_MS', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ir-xfer-'));
    tempDirs.push(workspace);
    delete process.env.GIT_CLONE_TIMEOUT_MS;
    delete process.env.GIT_TIMEOUT_MS;
    const exec: GitExecFile = async (_file, args) => {
      if (args.includes('remote')) {
        throw killedGitError('Command failed: git remote set-url');
      }
      return { stdout: '', stderr: '' };
    };
    const service = new GitCliService(path.join(workspace, 'originals'), exec);

    await expect(
      service.prepare({
        repositories: [
          { repository_url: 'https://example.com/small.git', base_branch: 'main' },
        ],
        workspacePath: workspace,
      }),
    ).rejects.toThrow(
      /timed out after 300000ms \(signal SIGTERM\) — увеличить таймаут: GIT_TIMEOUT_MS/,
    );
  });

  it('долгий перенос отдаёт onRepoProgress running по heartbeat, пока clone не вернулся', async () => {
    vi.useFakeTimers();
    try {
      const workspace = await mkdtemp(path.join(tmpdir(), 'ir-xfer-'));
      tempDirs.push(workspace);
      const repoUrl = 'https://example.com/slow.git';
      let release: (error: Error) => void = () => undefined;
      const ticks: WorkspaceProgressStatus[] = [];
      const exec: GitExecFile = () =>
        new Promise((_resolve, reject) => {
          release = reject;
        });
      const service = new GitCliService(
        path.join(workspace, 'originals'),
        exec,
        300_000,
        30_000,
        1_800_000,
      );

      const pending = service.prepare({
        repositories: [{ repository_url: repoUrl, base_branch: 'main' }],
        workspacePath: workspace,
        onRepoProgress: (_url, status) => {
          ticks.push(status);
        },
      });

      await vi.waitFor(() => expect(ticks).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(SESSION_HEARTBEAT_MS * 5);
      expect(ticks).toEqual(
        new Array(6).fill(WorkspaceProgressStatus.running),
      );

      release(killedGitError('Command failed: git clone --bare'));
      await expect(pending).rejects.toThrow(/timed out after 1800000ms/);
      expect(ticks).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('detectInstallCommand — детект манифестов', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  const repoWith = async (files: string[]): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ir-repo-'));
    roots.push(dir);
    await Promise.all(files.map((file) => writeFile(path.join(dir, file), '{}')));
    return dir;
  };

  it('package-lock.json → npm ci', async () => {
    expect(detectInstallCommand(await repoWith(['package-lock.json']))).toEqual({
      file: 'npm',
      args: ['ci'],
    });
  });

  it('pnpm-lock.yaml → pnpm install', async () => {
    expect(detectInstallCommand(await repoWith(['pnpm-lock.yaml']))).toEqual({
      file: 'pnpm',
      args: ['install'],
    });
  });

  it('yarn.lock → yarn install', async () => {
    expect(detectInstallCommand(await repoWith(['yarn.lock']))).toEqual({
      file: 'yarn',
      args: ['install'],
    });
  });

  it('bun.lockb → bun install', async () => {
    expect(detectInstallCommand(await repoWith(['bun.lockb']))).toEqual({
      file: 'bun',
      args: ['install'],
    });
  });

  it('package.json без lock → npm install', async () => {
    expect(detectInstallCommand(await repoWith(['package.json']))).toEqual({
      file: 'npm',
      args: ['install'],
    });
  });

  it('go.mod → go mod download', async () => {
    expect(detectInstallCommand(await repoWith(['go.mod']))).toEqual({
      file: 'go',
      args: ['mod', 'download'],
    });
  });

  it('нет манифеста → null (ставить нечего)', async () => {
    expect(detectInstallCommand(await repoWith([]))).toBeNull();
  });
});

describe('parseRunCommand', () => {
  it('достаёт команду из секции Run и выбрасывает cd/комментарии', () => {
    const md = [
      '# Setup',
      '',
      '## Install Dependencies',
      '```bash',
      'npm ci',
      '```',
      '',
      '## Run',
      '```bash',
      'cd /workspaces/issue-1/app',
      '# запуск',
      'npm run dev',
      '```',
      '',
      '## Notes',
      'что-то',
    ].join('\n');
    expect(parseRunCommand(md)).toEqual({
      file: 'sh',
      args: ['-c', 'npm run dev'],
    });
  });

  it('понимает секцию «Запуск» и однострочный cd && …', () => {
    const md = '## Запуск\n```bash\ncd app && npx vite --port 5173\n```\n';
    expect(parseRunCommand(md)).toEqual({
      file: 'sh',
      args: ['-c', 'npx vite --port 5173'],
    });
  });

  it('нет секции Run / пустая / null → null', () => {
    expect(parseRunCommand(null)).toBeNull();
    expect(parseRunCommand('# Setup\nnpm ci')).toBeNull();
    expect(parseRunCommand('## Run\n```bash\ncd x\n```')).toBeNull();
  });
});

describe('extractPort', () => {
  it('вытаскивает порт из Vite-подобного вывода и флага --port', () => {
    expect(extractPort('  ➜  Local:   http://localhost:5173/')).toBe(5173);
    expect(extractPort('ready on http://127.0.0.1:3000')).toBe(3000);
    expect(extractPort('npx vite --port 4200')).toBe(4200);
  });

  it('нет порта → null, нечисловое/вне диапазона игнорируется', () => {
    expect(extractPort('starting…')).toBeNull();
    expect(extractPort('localhost:abc')).toBeNull();
    expect(extractPort('localhost:99999')).toBeNull();
  });
});

describe('GitCliService.startDevServer', () => {
  it('нет команды запуска → { port: null, message } без spawn', async () => {
    const service = new GitCliService('/tmp/originals', () => {
      throw new Error('exec must not run');
    });
    const result = await service.startDevServer('/tmp/repo', null);
    expect(result.port).toBeNull();
    expect(result.message).toContain('RUN_INSTRUCTIONS');
  });
});

describe('GitCliService.installDependencies', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  const tempDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ir-install-'));
    roots.push(dir);
    return dir;
  };

  it('npm ci запускается, а repoPath с node_modules пропускается', async () => {
    const repo = await tempDir();
    await writeFile(path.join(repo, 'package-lock.json'), '{}');
    const calls: string[] = [];
    const exec: GitExecFile = (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );

    await service.installDependencies([repo]);
    expect(calls).toEqual(['npm ci']);

    await mkdir(path.join(repo, 'node_modules'), { recursive: true });
    calls.length = 0;
    await service.installDependencies([repo]);
    expect(calls).toEqual([]);
  });

  it('go mod download не пропускается при наличии node_modules', async () => {
    const repo = await tempDir();
    await writeFile(path.join(repo, 'go.mod'), 'module example.com/x');
    await mkdir(path.join(repo, 'node_modules'), { recursive: true });
    const calls: string[] = [];
    const exec: GitExecFile = (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );

    await service.installDependencies([repo]);
    expect(calls).toEqual(['go mod download']);
  });

  it('нет манифеста → команда не запускается', async () => {
    const repo = await tempDir();
    const calls: string[] = [];
    const exec: GitExecFile = (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );

    await service.installDependencies([repo]);
    expect(calls).toEqual([]);
  });

  it('ненулевой exit установки → reject (init-fail)', async () => {
    const repo = await tempDir();
    await writeFile(path.join(repo, 'package-lock.json'), '{}');
    const exec: GitExecFile = () =>
      Promise.reject(
        Object.assign(new Error('Command failed: npm ci'), { code: 1 }),
      );
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );

    await expect(service.installDependencies([repo])).rejects.toThrow(
      /dependency install failed \(npm ci\)/,
    );
  });
});

describe('GitCliService.commitAndPush — squash + force-push', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it('squashBase → push с --force (remote-ветка уже существует от предыдущего прогона)', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ir-force-'));
    roots.push(repo);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const execCalls: { args: string[]; cwd?: string }[] = [];
    const exec: GitExecFile = (_file, args, options) => {
      execCalls.push({ args: [...args], cwd: options.cwd });
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );

    await service.commitAndPush({
      repoPath: repo,
      branchName: 'feature/fix-bug-abc123',
      commitMessage: 'feat: Fix bug',
      squashBase: 'origin/main',
    });

    const pushCall = execCalls.find(
      (call) => call.args.includes('push'),
    );
    expect(pushCall).toBeDefined();
    expect(pushCall!.args).toContain('--force');
    expect(pushCall!.args).toContain('--set-upstream');
    expect(pushCall!.args).toContain('feature/fix-bug-abc123');
  });

  it('без squashBase → push БЕЗ --force (обычный fast-forward)', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ir-noforce-'));
    roots.push(repo);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const execCalls: { args: string[]; cwd?: string }[] = [];
    const exec: GitExecFile = (_file, args, options) => {
      execCalls.push({ args: [...args], cwd: options.cwd });
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );

    await service.commitAndPush({
      repoPath: repo,
      branchName: 'feature/no-squash',
      commitMessage: 'feat: No squash',
    });

    const pushCall = execCalls.find(
      (call) => call.args.includes('push'),
    );
    expect(pushCall).toBeDefined();
    expect(pushCall!.args).not.toContain('--force');
  });

  it('squashBase + BITBUCKET_TOKEN → push с --force и credential.helper', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ir-token-'));
    roots.push(repo);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const execCalls: { args: string[] }[] = [];
    const exec: GitExecFile = (_file, args) => {
      execCalls.push({ args: [...args] });
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(
      path.join(repo, 'originals'),
      exec,
      10_000,
    );
    const prev = process.env.BITBUCKET_TOKEN;
    process.env.BITBUCKET_TOKEN = 'test-token';
    try {
      await service.commitAndPush({
        repoPath: repo,
        branchName: 'feature/token-test',
        commitMessage: 'feat: Token',
        squashBase: 'origin/main',
      });

      const pushCall = execCalls.find((call) => call.args.includes('push'));
      expect(pushCall).toBeDefined();
      expect(pushCall!.args).toContain('--force');
      expect(
        pushCall!.args.some(
          (arg) => arg.startsWith('credential.helper=') && arg.includes('test-token'),
        ),
      ).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.BITBUCKET_TOKEN;
      else process.env.BITBUCKET_TOKEN = prev;
    }
  });

  it('identity через -c: в контейнере нет user.name/user.email в конфиге', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ir-ident-'));
    roots.push(repo);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const calls: string[][] = [];
    const exec: GitExecFile = (_file, args) => {
      calls.push([...args]);
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(path.join(repo, 'originals'), exec, 10_000);

    await service.commitAndPush({
      repoPath: repo,
      branchName: 'feature/identity',
      commitMessage: 'feat: Identity',
    });

    const commitCall = calls.find((args) => args.includes('commit'));
    expect(commitCall).toBeDefined();
    expect(commitCall).toContain('user.name=issue-resolver');
    expect(commitCall).toContain('user.email=issue-resolver@localhost');
  });

  it('ошибка коммита → reject (раньше глоталась и пушилась ветка без коммитов)', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ir-commiterr-'));
    roots.push(repo);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const exec: GitExecFile = (_file, args) => {
      if (args.includes('commit')) {
        return Promise.reject(
          new Error('Command failed: git commit\nAuthor identity unknown'),
        );
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(path.join(repo, 'originals'), exec, 10_000);

    await expect(
      service.commitAndPush({
        repoPath: repo,
        branchName: 'feature/identity-fail',
        commitMessage: 'feat: Identity fail',
      }),
    ).rejects.toThrow(/Author identity unknown/);
  });

  it('«nothing to commit» — не ошибка: пуш всё равно выполняется', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'ir-nothing-'));
    roots.push(repo);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const calls: string[][] = [];
    const exec: GitExecFile = (_file, args) => {
      calls.push([...args]);
      if (args.includes('commit')) {
        return Promise.reject(
          new Error('Command failed: git commit\nnothing to commit, working tree clean'),
        );
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    const service = new GitCliService(path.join(repo, 'originals'), exec, 10_000);

    await expect(
      service.commitAndPush({
        repoPath: repo,
        branchName: 'feature/nothing',
        commitMessage: 'feat: Nothing',
      }),
    ).resolves.toBeTruthy();
    expect(calls.some((args) => args.includes('push'))).toBe(true);
  });
});

describe('GitCliService.prepare — идемпотентность', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it('повторный prepare не клонирует, install не переустанавливает зависимости', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'ir-idem-'));
    roots.push(workspace);
    const repoUrl = 'https://example.com/app.git';
    const repoPath = path.join(workspace, 'app');
    await mkdir(repoPath, { recursive: true });
    await writeFile(path.join(repoPath, 'package-lock.json'), '{}');

    const calls: { file: string; args: string[] }[] = [];
    const exec: GitExecFile = async (file, args) => {
      calls.push({ file, args });
      if (file === 'git' && args[0] === 'clone' && !args.includes('--bare')) {
        await mkdir(path.join(repoPath, '.git'), { recursive: true });
      }
      if (file === 'npm') {
        await mkdir(path.join(repoPath, 'node_modules'), { recursive: true });
      }
      return { stdout: '', stderr: '' };
    };
    const service = new GitCliService(
      path.join(workspace, 'originals'),
      exec,
      10_000,
    );

    const first = await service.prepare({
      repositories: [{ repository_url: repoUrl, base_branch: 'main' }],
      workspacePath: workspace,
    });
    await service.installDependencies(first.repoWorkspaces.map((ws) => ws.path));
    expect(
      calls.some(
        (call) =>
          call.file === 'git' &&
          call.args[0] === 'clone' &&
          !call.args.includes('--bare'),
      ),
    ).toBe(true);
    expect(calls.some((call) => call.file === 'npm')).toBe(true);

    calls.length = 0;
    const second = await service.prepare({
      repositories: [{ repository_url: repoUrl, base_branch: 'main' }],
      workspacePath: workspace,
    });
    await service.installDependencies(second.repoWorkspaces.map((ws) => ws.path));

    expect(second.repoWorkspaces).toEqual(first.repoWorkspaces);
    expect(
      calls.filter((call) =>
        ['clone', 'fetch', 'pull'].includes(call.args[0]),
      ),
    ).toEqual([]);
    expect(calls).toEqual([
      {
        file: 'git',
        args: ['-C', repoPath, 'config', 'core.longpaths', 'true'],
      },
    ]);
  });
});