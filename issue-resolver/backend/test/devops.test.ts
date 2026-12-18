import { RunInstructionsStatus } from '@issue-resolver/shared';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeContainerController } from '../src/docker/controller';
import { devOpsFactoryFor } from '../src/deps';
import { FakeGitService } from '../src/git/service';
import type { GitPrepareInput, GitPrepareResult } from '../src/git/service';
import { PORT_RANGE_LABEL } from '../src/port-allocator';
import { FakePiRunner } from '../src/pi/runner';
import { RpcPiRunner } from '../src/pi/rpc-runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import {
  PiDevOpsAgent,
  RUN_INSTRUCTIONS_FILE,
  loadDevOpsPrompt,
  renderDevOpsPrompt,
} from '../src/workflow/devops';
import type { DevOpsResult } from '../src/workflow/devops';
import { DEVOPS_SYSTEM_APPEND } from '../src/workflow/prompts';
import type {
  RunInstructionsPort,
  WorkspaceProgress,
} from '../src/workflow/engine';
import { prepareWorkspace } from '../src/workflow/engine';
import { FakeDevOpsAgent } from './fixtures/fake-devops';

vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }));

import { spawn } from 'node:child_process';

const spawnMock = vi.mocked(spawn);

const REPO_URL = 'https://example.com/acme/app.git';
const ROW_ID = 'issue-repository-1';
const repos = [
  { id: ROW_ID, repository_url: REPO_URL, base_branch: 'main' },
];

class FakeRunInstructionsStore implements RunInstructionsPort {
  readonly statuses = new Map<string, RunInstructionsStatus>();
  readonly instructions = new Map<string, string>();
  readonly credentials = new Map<string, string>();
  readonly saved: { issueRepositoryId: string; instructions: string }[] = [];
  readonly failed: string[] = [];

  getStatus(issueRepositoryId: string): RunInstructionsStatus | undefined {
    return this.statuses.get(issueRepositoryId);
  }

  getInstructions(issueRepositoryId: string): string | null {
    return this.instructions.get(issueRepositoryId) ?? null;
  }

  getCredentials(repoUrl: string): string | null {
    return this.credentials.get(repoUrl) ?? null;
  }

  saveGenerated(issueRepositoryId: string, instructions: string): void {
    this.saved.push({ issueRepositoryId, instructions });
    this.instructions.set(issueRepositoryId, instructions);
    this.statuses.set(issueRepositoryId, RunInstructionsStatus.generated);
  }

  saveFailed(issueRepositoryId: string): void {
    this.failed.push(issueRepositoryId);
    this.statuses.set(issueRepositoryId, RunInstructionsStatus.failed);
  }
}

class FailingInstallGitService extends FakeGitService {
  override async installDependencies(): Promise<void> {
    throw new Error('install boom');
  }
}

const roots: string[] = [];

const tempRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'ir-devops-'));
  roots.push(root);
  return root;
};

function makeFakeChild(): EventEmitter & {
  stdin: { writable: boolean; write: (chunk: string) => boolean };
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  kill: (signal?: string) => boolean;
} {
  const child = new EventEmitter() as EventEmitter & {
    stdin: { writable: boolean; write: (chunk: string) => boolean };
    stdout: EventEmitter;
    stderr: EventEmitter;
    killed: boolean;
    kill: (signal?: string) => boolean;
  };
  child.stdin = { writable: true, write: () => true };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

const emit = (
  child: EventEmitter & { stdout: EventEmitter },
  event: Record<string, unknown>,
): void => {
  child.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`));
};

const settle = (child: EventEmitter & { stdout: EventEmitter }): void => {
  emit(child, { type: 'agent_settled', aborted: false });
  emit(child, {
    type: 'response',
    command: 'get_session_stats',
    success: true,
    data: { sessionId: 's1' },
  });
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('prepareWorkspace — анализ run_instructions', () => {
  it('статус не generated: devops вызывается, инструкции и analyzing-прогресс сохранены', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.unknown);
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm ci',
    });
    const factoryCalls: {
      containerName: string;
      hostWorkspaceDir: string;
      containerWorkspaceDir: string;
    }[] = [];
    const progress: WorkspaceProgress[] = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new FakeGitService(),
        workspaceRoot: root,
        devops: (params) => {
          factoryCalls.push({
            containerName: params.containerName,
            hostWorkspaceDir: params.hostWorkspaceDir,
            containerWorkspaceDir: params.containerWorkspaceDir,
          });
          return agent;
        },
        runInstructions: store,
      },
      { id: 'issue-1' },
      repos,
      (item) => progress.push(item),
    );

    expect(agent.calls).toEqual([
      {
        workspaceDir: '/workspaces/issue-1',
        repoUrl: REPO_URL,
        repoName: 'app',
      },
    ]);
    expect(factoryCalls).toEqual([
      {
        containerName: 'issue-resolver-issue-1',
        hostWorkspaceDir: join(root, 'issue-1'),
        containerWorkspaceDir: '/workspaces/issue-1',
      },
    ]);
    expect(store.saved).toEqual([
      { issueRepositoryId: ROW_ID, instructions: '# Run\nnpm ci' },
    ]);
    expect(progress).toContainEqual({
      step: 'devops',
      repo: 'app',
      status: 'running',
    });
    expect(progress).toContainEqual({
      step: 'devops',
      repo: 'app',
      status: 'done',
      message: 'Инструкции сохранены',
    });
    const steps = progress.map((item) => item.step);
    expect(steps.indexOf('devops')).toBeGreaterThan(steps.indexOf('cloning'));
    expect(steps.indexOf('devops')).toBeLessThan(steps.indexOf('installing'));
  });

  it('клон вне канонической папки: агент получает разрешённый путь, имя остаётся именем', async () => {
    class NestedGitService extends FakeGitService {
      async prepare(input: GitPrepareInput): Promise<GitPrepareResult> {
        return {
          repoWorkspaces: input.repositories.map((repo) => ({
            repoUrl: repo.repository_url,
            path: `${input.workspacePath}/reference/app-nest`,
            branch: 'main',
          })),
        };
      }
    }

    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.unknown);
    const runs: Array<{ repoName: string; repoPath?: string }> = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new NestedGitService(),
        workspaceRoot: root,
        devops: () => ({
          async runDevOps(
            _workspaceDir: string,
            _repoUrl: string,
            repoName: string,
            _devServerPort?: number,
            repoPath?: string,
          ): Promise<DevOpsResult> {
            runs.push({ repoName, repoPath });
            return { success: true, instructions: '# Run' };
          },
        }),
        runInstructions: store,
      },
      { id: 'issue-1' },
      repos,
    );

    expect(runs).toEqual([{ repoName: 'app', repoPath: 'reference/app-nest' }]);
  });

  it('статус generated: devops запускается с кэшем в промпте и обновляет инструкции', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.generated);
    store.instructions.set(ROW_ID, '# Run\nnpm run dev');
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm run dev\n',
    });
    const seen: Array<string | null | undefined> = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new FakeGitService(),
        workspaceRoot: root,
        devops: (params) => {
          seen.push(params.cachedInstructions);
          return agent;
        },
        runInstructions: store,
      },
      { id: 'issue-1' },
      repos,
    );

    expect(agent.calls).toHaveLength(1);
    expect(seen).toEqual(['# Run\nnpm run dev']);
    expect(store.saved).toEqual([
      { issueRepositoryId: ROW_ID, instructions: '# Run\nnpm run dev\n' },
    ]);
  });

  it('первый запуск без кэша: агент не получает инструкций', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.unknown);
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm run dev',
    });
    const seen: Array<string | null | undefined> = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new FakeGitService(),
        workspaceRoot: root,
        devops: (params) => {
          seen.push(params.cachedInstructions);
          return agent;
        },
        runInstructions: store,
      },
      { id: 'issue-1' },
      repos,
    );

    expect(seen).toEqual([null]);
    expect(store.saved).toEqual([
      { issueRepositoryId: ROW_ID, instructions: '# Run\nnpm run dev' },
    ]);
  });

  it('тестовый аккаунт: devops получает его из настроек репозитория', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.unknown);
    store.credentials.set(REPO_URL, 'https://dev.example.com · robot · secret');
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run\nnpm run dev',
    });
    const seen: Array<string | null | undefined> = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new FakeGitService(),
        workspaceRoot: root,
        devops: (params) => {
          seen.push(params.credentials);
          return agent;
        },
        runInstructions: store,
      },
      { id: 'issue-1' },
      repos,
    );

    expect(seen).toEqual(['https://dev.example.com · robot · secret']);
  });

  it('фейл анализа: статус failed, прогресс analyzing error', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.failed);
    const agent = new FakeDevOpsAgent({
      success: false,
      instructions: null,
      error: 'no lockfile found',
    });
    const progress: WorkspaceProgress[] = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new FakeGitService(),
        workspaceRoot: root,
        devops: () => agent,
        runInstructions: store,
      },
      { id: 'issue-1' },
      repos,
      (item) => progress.push(item),
    );

    expect(store.failed).toEqual([ROW_ID]);
    expect(store.saved).toHaveLength(0);
    expect(progress).toContainEqual({
      step: 'devops',
      repo: 'app',
      status: 'error',
      message: 'no lockfile found',
    });
  });

  it('фейл install сбрасывает ранее generated инструкции в failed', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.generated);
    store.instructions.set(ROW_ID, '## Run\n```bash\nnpm run dev\n```');
    const root = await tempRoot();
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '## Run\n```bash\nnpm run dev\n```',
    });

    await expect(
      prepareWorkspace(
        {
          container: new FakeContainerController(),
          git: new FailingInstallGitService(),
          workspaceRoot: root,
          devops: () => agent,
          runInstructions: store,
        },
        { id: 'issue-1' },
        repos,
      ),
    ).rejects.toThrow('install boom');

    expect(store.failed).toEqual([ROW_ID]);
  });

  it('onDevOpsStdout/Stderr получают имя репозитория вместе с выводом', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.unknown);
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '# Run',
    });
    const stdout: Array<[string, string]> = [];
    const stderr: Array<[string, string]> = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git: new FakeGitService(),
        workspaceRoot: root,
        devops: (params) => {
          params.onStdout?.('installing deps\n');
          params.onStderr?.('warning\n');
          return agent;
        },
        runInstructions: store,
        onDevOpsStdout: (repo, chunk) => stdout.push([repo, chunk]),
        onDevOpsStderr: (repo, chunk) => stderr.push([repo, chunk]),
      },
      { id: 'issue-1' },
      repos,
    );

    expect(stdout).toEqual([['app', 'installing deps\n']]);
    expect(stderr).toEqual([['app', 'warning\n']]);
  });
});

describe('prepareWorkspace — запуск dev-сервера', () => {
  const enabledRepo = [
  { id: ROW_ID, repository_url: REPO_URL, base_branch: 'main' },
];

  it('после install поднимает dev-сервер и публикует devPort', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.generated);
    store.instructions.set(ROW_ID, '## Run\n```bash\nnpm run dev\n```');
    const git = new FakeGitService();
    const progress: WorkspaceProgress[] = [];
    const root = await tempRoot();
    const repoDir = join(root, 'issue-1', 'app');
    const agent = new FakeDevOpsAgent({
      success: true,
      instructions: '## Run\n```bash\nnpm run dev\n```',
    });

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git,
        workspaceRoot: root,
        devops: () => agent,
        runInstructions: store,
      },
      { id: 'issue-1' },
      enabledRepo,
      (item) => progress.push(item),
    );

    expect(git.devServersStarted).toEqual([
      {
        repoPath: repoDir,
        instructions: '## Run\n```bash\nnpm run dev\n```',
      },
    ]);
    expect(progress).toContainEqual({
      step: 'dev_server',
      repo: 'app',
      status: 'running',
    });
    expect(progress).toContainEqual({
      step: 'dev_server',
      repo: 'app',
      status: 'done',
      message: 'localhost:5173',
      devPort: 5173,
    });
    const steps = progress.map((item) => item.step);
    expect(steps.indexOf('dev_server')).toBeGreaterThan(steps.indexOf('installing'));
    expect(steps.indexOf('dev_server')).toBeLessThan(steps.lastIndexOf('ready'));
  });

  it('порт не найден → warning, подготовка всё равно ready', async () => {
    const store = new FakeRunInstructionsStore();
    store.statuses.set(ROW_ID, RunInstructionsStatus.generated);
    const git = new FakeGitService();
    git.devServerResult = { port: null, message: 'порт не найден' };
    const progress: WorkspaceProgress[] = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git,
        workspaceRoot: root,
        runInstructions: store,
      },
      { id: 'issue-1' },
      enabledRepo,
      (item) => progress.push(item),
    );

    expect(progress).toContainEqual({
      step: 'dev_server',
      repo: 'app',
      status: 'warning',
      message: 'порт не найден',
    });
    expect(progress).toContainEqual({ step: 'ready', status: 'done' });
  });

  it('bootstrap_enabled=false → dev-сервер не запускается', async () => {
    const git = new FakeGitService();
    const progress: WorkspaceProgress[] = [];
    const root = await tempRoot();

    await prepareWorkspace(
      {
        container: new FakeContainerController(),
        git,
        workspaceRoot: root,
        runInstructions: new FakeRunInstructionsStore(),
      },
      { id: 'issue-1' },
      [{ id: ROW_ID, repository_url: REPO_URL, base_branch: 'main', bootstrap_enabled: false }],
      (item) => progress.push(item),
    );

    expect(git.devServersStarted).toEqual([]);
    expect(progress.some((item) => item.step === 'dev_server')).toBe(false);
  });
});

describe('PiDevOpsAgent', () => {
  it('читает RUN_INSTRUCTIONS.md и передаёт отрендеренный промпт в pi', async () => {
    const root = await tempRoot();
    const repoDir = join(root, 'app');
    await mkdir(repoDir, { recursive: true });
    await writeFile(join(repoDir, RUN_INSTRUCTIONS_FILE), '# Install\nnpm install');
    const template = join(root, 'devops.md');
    await writeFile(template, 'DIR={{REPO_DIR}} NAME={{REPO_NAME}}');

    const pi = new FakePiRunner();
    const agent = new PiDevOpsAgent({
      pi,
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      promptPath: template,
    });

    const result = await agent.runDevOps(
      '/workspaces/issue-1',
      REPO_URL,
      'app',
      5101,
      'app',
    );

    expect(result).toEqual({
      success: true,
      instructions: '# Install\nnpm install',
      stats: null,
    });
    expect(pi.calls).toHaveLength(1);
    expect(pi.calls[0].prompt).toContain(
      'DIR=/workspaces/issue-1/app NAME=app',
    );
    expect(pi.calls[0].prompt).toContain('One step, one axis');
    expect(pi.calls[0].prompt).not.toContain('## Memory');
    expect(pi.calls[0].prompt).not.toContain('Output contract');
    expect(pi.calls[0].options?.cwd).toBe('/workspaces/issue-1');
    expect(pi.calls[0].options?.systemAppend).toContain(
      RUN_INSTRUCTIONS_FILE,
    );
  });

  it('repoPath ведёт агента в чужую папку, REPO_NAME остаётся именем', async () => {
    const root = await tempRoot();
    const nested = join(root, 'reference', 'app-nest');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, RUN_INSTRUCTIONS_FILE), '# Install\nnpm ci');
    const template = join(root, 'devops.md');
    await writeFile(template, 'DIR={{REPO_DIR}} NAME={{REPO_NAME}}');

    const pi = new FakePiRunner();
    const agent = new PiDevOpsAgent({
      pi,
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      promptPath: template,
    });

    const result = await agent.runDevOps(
      '/workspaces/issue-1',
      REPO_URL,
      'app',
      5101,
      'reference/app-nest',
    );

    expect(result).toEqual({
      success: true,
      instructions: '# Install\nnpm ci',
      stats: null,
    });
    expect(pi.calls[0].prompt).toContain(
      'DIR=/workspaces/issue-1/reference/app-nest NAME=app',
    );
  });

  it('пробрасывает thinkingLevel в pi.run', async () => {
    const root = await tempRoot();
    await mkdir(join(root, 'app'), { recursive: true });
    await writeFile(join(root, 'app', RUN_INSTRUCTIONS_FILE), '# Run');
    const template = join(root, 'devops.md');
    await writeFile(template, '{{REPO_DIR}}');

    const pi = new FakePiRunner();
    const agent = new PiDevOpsAgent({
      pi,
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      thinkingLevel: 'xhigh',
      promptPath: template,
    });

    await agent.runDevOps('/workspaces/issue-1', REPO_URL, 'app', 5101, 'app');

    expect(pi.calls).toHaveLength(1);
    expect(pi.calls[0].options?.thinkingLevel).toBe('xhigh');
  });

  it('thinkingLevel доезжает до argv spawn (--thinking high)', async () => {
    const root = await tempRoot();
    await mkdir(join(root, 'app'), { recursive: true });
    await writeFile(join(root, 'app', RUN_INSTRUCTIONS_FILE), '# Run');
    const template = join(root, 'devops.md');
    await writeFile(template, '{{REPO_DIR}}');

    const child = makeFakeChild();
    spawnMock.mockReturnValue(child as unknown as ChildProcess);

    const agent = new PiDevOpsAgent({
      pi: new RpcPiRunner('resolve', 'local'),
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      thinkingLevel: 'high',
      promptPath: template,
    });

    const promise = agent.runDevOps(
      '/workspaces/issue-1',
      REPO_URL,
      'app',
      5101,
      'app',
    );

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--thinking') + 1]).toBe('high');

    settle(child);
    await promise;
    spawnMock.mockReset();
  });

  it('нет файла инструкции: success false с понятной причиной', async () => {
    const root = await tempRoot();
    await mkdir(join(root, 'app'), { recursive: true });
    const template = join(root, 'devops.md');
    await writeFile(template, '{{REPO_DIR}}');

    const agent = new PiDevOpsAgent({
      pi: new FakePiRunner(),
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      promptPath: template,
    });

    const result = await agent.runDevOps(
      '/workspaces/issue-1',
      REPO_URL,
      'app',
      5101,
      'app',
    );

    expect(result.success).toBe(false);
    expect(result.instructions).toBeNull();
    expect(result.error).toContain(RUN_INSTRUCTIONS_FILE);
  });

  it('renderDevOpsPrompt заменяет все вхождения плейсхолдеров', () => {
    expect(
      renderDevOpsPrompt(
        '{{REPO_DIR}}/{{REPO_NAME}} @ {{REPO_DIR}} :{{DEV_SERVER_PORT}}',
        '/a',
        'b',
        5101,
      ),
    ).toBe('/a/b @ /a :5101');
  });

  it('renderDevOpsPrompt отдаёт кэш инструкций или явное «нет»', () => {
    const template = '## Cached\n{{CACHED_INSTRUCTIONS}}';
    expect(
      renderDevOpsPrompt(template, '/a', 'b', 5101, null, null, null, null, '# Run\nnpm ci'),
    ).toBe('## Cached\n# Run\nnpm ci');
    expect(
      renderDevOpsPrompt(template, '/a', 'b', 5101, null, null, null, null, null),
    ).toContain('no saved instructions yet');
  });

  it('системный append девопса не дублирует codemode — его несёт capabilities', () => {
    expect(DEVOPS_SYSTEM_APPEND).not.toContain('codemode');
  });

  it('промпт девопса несёт общий блок про codemode', () => {
    const text = loadDevOpsPrompt('/a', 'app', 5100);

    expect(text).toContain('`codemode` — prefer it over a pile of single calls');
  });

  it('промпт девопса не несёт правил вождения страницей — его ось curl', () => {
    const text = loadDevOpsPrompt('/a', 'app', 5100);

    expect(text).not.toContain('Driving a page');
    expect(text).not.toContain('ONE `bash` call');
  });

  it('промпт девопса несёт routing-блок своих скиллов', () => {
    const text = loadDevOpsPrompt('/a', 'app', 5100);

    expect(text).toContain('Skills you have');
    expect(text).toContain('skill("container-environment")');
    expect(text).toContain('skill("devops-recipes")');
  });

  it('renderDevOpsPrompt отдаёт тестовый аккаунт девопсу', () => {
    const template = '## Test account\n{{CREDENTIALS}}';
    const withAccount = renderDevOpsPrompt(
      template,
      '/a',
      'b',
      5101,
      null,
      null,
      null,
      null,
      null,
      'https://dev · robot · secret',
    );
    expect(withAccount).toContain('https://dev · robot · secret');
    expect(
      renderDevOpsPrompt(template, '/a', 'b', 5101, null, null, null, null, null, null),
    ).toContain('None supplied');
  });

  it('диапазон entry-портов в промпте = константа аллокатора', () => {
    const text = renderDevOpsPrompt(
      'outside `{{DEV_PORT_RANGE}}`',
      '/a',
      'b',
      5101,
    );

    expect(text).toBe(`outside \`${PORT_RANGE_LABEL}\``);
    expect(text).not.toContain('{{');
  });

  it('entry-порт всегда конкретный: ни AUTO, ни пустого значения в промпте', () => {
    const text = renderDevOpsPrompt('{{DEV_SERVER_PORT}}', '/a', 'b', 5123);

    expect(text).toBe('5123');
    expect(text).not.toContain('AUTO');
  });

  it('без выделенного порта агент не стартует и объясняет причину', async () => {
    const root = await tempRoot();
    await mkdir(join(root, 'app'), { recursive: true });
    const template = join(root, 'devops.md');
    await writeFile(template, '{{DEV_SERVER_PORT}}');

    const agent = new PiDevOpsAgent({
      pi: new FakePiRunner(),
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      promptPath: template,
    });

    const result = await agent.runDevOps(
      '/workspaces/issue-1',
      REPO_URL,
      'app',
      undefined as unknown as number,
      'app',
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('не выделен entry-порт');
  });
});

describe('devOpsFactoryFor — проброс полей в pi.run', () => {
  it('issueId/iterationId/stepRunId/registry и tagInstructions не теряются', async () => {
    const root = await tempRoot();
    await mkdir(join(root, 'app'), { recursive: true });
    await writeFile(join(root, 'app', RUN_INSTRUCTIONS_FILE), '# Run');

    const pi = new FakePiRunner();
    const registry = new InMemoryStepSessionRegistry();
    const tagInstructions = '## Tag\nrun proxy on :8081';
    const factory = devOpsFactoryFor(pi as unknown as RpcPiRunner, 5000);

    const agent = factory({
      containerName: 'issue-resolver-issue-1',
      hostWorkspaceDir: root,
      containerWorkspaceDir: '/workspaces/issue-1',
      issueId: 'issue-1',
      iterationId: 'iter-1',
      stepRunId: 'issue.issue-1.devops',
      registry,
      tagInstructions,
      model: 'opus',
      thinkingLevel: 'high',
      timeoutMs: 1234,
      onStdout: () => {},
      onStderr: () => {},
    });

    await agent.runDevOps('/workspaces/issue-1', REPO_URL, 'app', 5101, 'app');

    expect(pi.calls).toHaveLength(1);
    expect(pi.calls[0].options).toMatchObject({
      issueId: 'issue-1',
      iterationId: 'iter-1',
      stepRunId: 'issue.issue-1.devops',
      registry,
    });
    expect(pi.calls[0].prompt).toContain('run proxy on :8081');
  });
});