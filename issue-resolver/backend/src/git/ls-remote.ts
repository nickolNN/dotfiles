import { messageOf } from '../util/errors';
import { createGitContext, defaultGitExecFile, type GitExecFile } from './exec';

export const RemoteBranchState = Object.freeze({
  exists: 'exists',
  missing: 'missing',
  unknown: 'unknown',
} as const);
export type RemoteBranchState =
  (typeof RemoteBranchState)[keyof typeof RemoteBranchState];

const LS_REMOTE_TIMEOUT_MS = 10_000;

export interface RemoteBranchOptions {
  exec?: GitExecFile;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

function accessToken(env: NodeJS.ProcessEnv): string {
  return env.GITHUB_TOKEN || env.GITLAB_TOKEN || env.BITBUCKET_TOKEN || '';
}

export async function remoteBranchState(
  repoUrl: string,
  branch: string,
  options: RemoteBranchOptions = {},
): Promise<RemoteBranchState> {
  const env = options.env ?? process.env;
  const token = accessToken(env);
  const context = createGitContext(
    options.exec ?? defaultGitExecFile,
    options.timeoutMs ?? lsRemoteTimeoutMs(),
  );
  const args = [
    ...(token
      ? [
          '-c',
          `credential.helper=!f() { echo "password=${token}"; echo "username=x-access-token"; }; f`,
        ]
      : []),
    'ls-remote',
    '--heads',
    repoUrl,
    branch,
  ];

  try {
    const stdout = await context.git(args);
    return stdout.trim().length > 0
      ? RemoteBranchState.exists
      : RemoteBranchState.missing;
  } catch (error) {
    console.error('ls-remote failed', {
      repoUrl,
      branch,
      error: messageOf(error),
    });
    return RemoteBranchState.unknown;
  }
}

function lsRemoteTimeoutMs(): number {
  const raw = Number(process.env.GIT_LS_REMOTE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : LS_REMOTE_TIMEOUT_MS;
}
