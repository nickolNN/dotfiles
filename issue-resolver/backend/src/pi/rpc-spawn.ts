import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidPiSessionId } from '@issue-resolver/shared';
import { childConcurrencyFor } from './child-concurrency';
import type { PiRunOptions } from './runner';

const READ_ONLY_EXTENSION_CANDIDATES = ['read-only-extension.ts', 'read-only-extension.js'];

const extensionPathCache = new Map<string, string | null>();

function resolveExtensionPath(names: readonly string[]): string | null {
  const key = names.join('|');
  const cached = extensionPathCache.get(key);
  if (cached !== undefined) return cached;
  const dir = dirname(fileURLToPath(import.meta.url));
  let found: string | null = null;
  for (const name of names) {
    const path = join(dir, name);
    if (existsSync(path)) {
      found = path;
      break;
    }
  }
  extensionPathCache.set(key, found);
  return found;
}

export function readOnlyExtensionPath(): string | null {
  return resolveExtensionPath(READ_ONLY_EXTENSION_CANDIDATES);
}

function readOnlyExtensionArgs(): string[] {
  const path = readOnlyExtensionPath();
  if (path === null) {
    throw new Error(
      'pi: read-only step has no guard extension — refusing to spawn an unguarded review',
    );
  }
  return ['--extension', path];
}

const ROUND_EXTENSION_CANDIDATES = ['round-extension.ts', 'round-extension.js'];

export function roundExtensionPath(): string | null {
  return resolveExtensionPath(ROUND_EXTENSION_CANDIDATES);
}

function roundExtensionArgs(): string[] {
  const path = roundExtensionPath();
  if (path === null) {
    throw new Error(
      'pi: refine step has no round extension — refusing to spawn without the round tool',
    );
  }
  return ['--extension', path];
}

const PROPOSE_ITERATION_EXTENSION_CANDIDATES = [
  'propose-iteration-extension.ts',
  'propose-iteration-extension.js',
];

const APPEND_TASK_NOTES_EXTENSION_CANDIDATES = [
  'append-task-notes-extension.ts',
  'append-task-notes-extension.js',
];

export function proposeIterationExtensionPath(): string | null {
  return resolveExtensionPath(PROPOSE_ITERATION_EXTENSION_CANDIDATES);
}

export function appendTaskNotesExtensionPath(): string | null {
  return resolveExtensionPath(APPEND_TASK_NOTES_EXTENSION_CANDIDATES);
}

function managerAskExtensionArgs(): string[] {
  const propose = proposeIterationExtensionPath();
  const notes = appendTaskNotesExtensionPath();
  if (propose === null || notes === null) {
    throw new Error(
      'pi: manager ask has no chat extensions — refusing to spawn without ' +
        'propose_iteration and append_task_notes',
    );
  }
  return ['--extension', propose, '--extension', notes];
}

const IMAGE_GUARD_EXTENSION_CANDIDATES = [
  'image-guard-extension.ts',
  'image-guard-extension.js',
];

export function imageGuardExtensionPath(): string | null {
  return resolveExtensionPath(IMAGE_GUARD_EXTENSION_CANDIDATES);
}

function imageGuardExtensionArgs(): string[] {
  const path = imageGuardExtensionPath();
  if (path === null) {
    throw new Error(
      'pi: step has no image guard extension — refusing to spawn a step that can pull images into its own context',
    );
  }
  return ['--extension', path];
}

const PUSH_GUARD_EXTENSION_CANDIDATES = [
  'push-guard-extension.ts',
  'push-guard-extension.js',
];

export function pushGuardExtensionPath(): string | null {
  return resolveExtensionPath(PUSH_GUARD_EXTENSION_CANDIDATES);
}

function pushGuardExtensionArgs(): string[] {
  const path = pushGuardExtensionPath();
  if (path === null) {
    throw new Error(
      'pi: step has no push guard extension — refusing to spawn an agent that could push',
    );
  }
  return ['--extension', path];
}

const STEP_RESULT_EXTENSION_CANDIDATES = [
  'step-result-extension.ts',
  'step-result-extension.js',
];

export function stepResultExtensionPath(): string | null {
  return resolveExtensionPath(STEP_RESULT_EXTENSION_CANDIDATES);
}

function stepResultExtensionArgs(): string[] {
  const path = stepResultExtensionPath();
  if (path === null) {
    throw new Error(
      'pi: step has no step_result extension — refusing to spawn a step that cannot end on its own deliverable',
    );
  }
  return ['--extension', path];
}

function skillArgs(skills: string[] | undefined): string[] {
  if (skills === undefined) return [];
  return ['--no-skills', ...skills.flatMap((dir) => ['--skill', dir])];
}

const PROJECT_TRUST_FLAGS = ['--approve'];

/**
 * The `skill` extension reads this, so a step advertises exactly the set its
 * own `--skill` flags allow and nothing else.
 */
export function skillAllowList(skills: string[] | undefined): string | undefined {
  if (skills === undefined) return undefined;
  return skills.map((dir) => basename(dir)).join(':');
}

export function guardsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bin', 'guards');
}

const LAUNCHER_ENV_KEYS = [
  'PI_SESSION_FILE',
  'PI_SESSION_ID',
  'PI_SESSION_NAME',
  'PI_MODEL',
  'PI_PROVIDER',
] as const;

export function stepAgentEnv(
  base: NodeJS.ProcessEnv,
  skillAllow?: string,
  autonomous?: boolean,
  childConcurrency?: number,
  childAllow?: string,
  childRosterDir?: string,
  managerAsk?: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of LAUNCHER_ENV_KEYS) delete env[key];
  if (skillAllow !== undefined) env.PI_SKILL_ALLOW = skillAllow;
  if (autonomous) env.PI_REFINE_AUTONOMOUS = '1';
  if (managerAsk) env.PI_MANAGER_ASK = '1';
  env.PI_SUBAGENT_SCOPE = 'user';
  env.PI_SUBAGENT_ALLOW = childAllow ?? '';
  if (childRosterDir) env.PI_SUBAGENT_ROSTER_DIR = childRosterDir;
  else delete env.PI_SUBAGENT_ROSTER_DIR;
  env.PI_SUBAGENT_MAX_CONCURRENCY = String(
    childConcurrency ?? childConcurrencyFor(1),
  );
  env.PI_OFFLINE = '1';
  env.PI_SKIP_VERSION_CHECK = '1';
  const pushGuard = pushGuardExtensionPath();
  if (pushGuard !== null) env.PI_PUSH_GUARD_PATH = pushGuard;
  else delete env.PI_PUSH_GUARD_PATH;
  env.PATH = base.PATH ? `${guardsDir()}:${base.PATH}` : guardsDir();
  return env;
}

function isTruthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes'].includes(value?.trim().toLowerCase() ?? '');
}

export interface RpcLaunchOptions {
  transport: 'docker' | 'local';
  piCommand: string;
  piArgs: string[];
  containerName: string;
  options: PiRunOptions;
}

export function sessionArgs(options: PiRunOptions): string[] {
  const sessionId = options.sessionId ?? options.stepRunId;
  if (sessionId !== undefined && !isValidPiSessionId(sessionId)) {
    throw new Error(`invalid Pi session id: ${JSON.stringify(sessionId)}`);
  }
  const verboseFlags = isTruthy(process.env.ISSUE_RESOLVER_AGENT_VERBOSE)
    ? ['--verbose']
    : [];
  return [
    ...(sessionId ? ['--session-id', sessionId] : []),
    ...(options.sessionDir ? ['--session-dir', options.sessionDir] : []),
    ...(options.sessionName ? ['--name', options.sessionName] : []),
    ...(options.systemAppend
      ? ['--append-system-prompt', options.systemAppend]
      : []),
    ...(options.tools?.length ? ['--tools', options.tools.join(',')] : []),
    ...(options.excludeTools?.length
      ? ['--exclude-tools', options.excludeTools.join(',')]
      : []),
    ...PROJECT_TRUST_FLAGS,
    ...imageGuardExtensionArgs(),
    ...pushGuardExtensionArgs(),
    ...stepResultExtensionArgs(),
    ...(options.readOnly ? readOnlyExtensionArgs() : []),
    ...(options.round ? roundExtensionArgs() : []),
    ...(options.managerAsk ? managerAskExtensionArgs() : []),
    ...skillArgs(options.skills),
    ...verboseFlags,
  ];
}

export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid !== undefined) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      if (!child.killed) child.kill(signal);
      return;
    }
  }
  if (!child.killed) child.kill(signal);
}

export function spawnRpcSession(launch: RpcLaunchOptions): ChildProcess {
  const { options } = launch;
  const modelArgs = options.model ? ['--model', options.model] : [];
  const thinkingArgs = options.thinkingLevel
    ? ['--thinking', options.thinkingLevel]
    : [];
  const sessionFlags = sessionArgs(options);
  const skillAllow = skillAllowList(options.skills);

  if (launch.transport === 'local') {
    return spawn(
      launch.piCommand,
      [
        ...launch.piArgs,
        '--mode',
        'rpc',
        ...sessionFlags,
        ...modelArgs,
        ...thinkingArgs,
      ],
      {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        env: stepAgentEnv(
          process.env,
          skillAllow,
          options.autonomous,
          options.childConcurrency,
          options.childAllow,
          options.childRosterDir,
          options.managerAsk,
        ),
      },
    );
  }

  return spawn(
    'docker',
    [
      'exec',
      '-i',
      ...(options.cwd ? ['-w', options.cwd] : []),
      '-e',
      'PI_SUBAGENT_SCOPE=user',
      '-e',
      `PI_SUBAGENT_ALLOW=${options.childAllow ?? ''}`,
      ...(options.childRosterDir
        ? ['-e', `PI_SUBAGENT_ROSTER_DIR=${options.childRosterDir}`]
        : []),
      '-e',
      `PI_SUBAGENT_MAX_CONCURRENCY=${options.childConcurrency ?? childConcurrencyFor(1)}`,
      ...(skillAllow !== undefined
        ? ['-e', `PI_SKILL_ALLOW=${skillAllow}`]
        : []),
      ...(options.autonomous ? ['-e', 'PI_REFINE_AUTONOMOUS=1'] : []),
      ...(options.managerAsk ? ['-e', 'PI_MANAGER_ASK=1'] : []),
      ...(pushGuardExtensionPath() !== null
        ? ['-e', `PI_PUSH_GUARD_PATH=${pushGuardExtensionPath()}`]
        : []),
      launch.containerName,
      launch.piCommand,
      ...launch.piArgs,
      '--mode',
      'rpc',
      ...sessionFlags,
      ...modelArgs,
      ...thinkingArgs,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
}