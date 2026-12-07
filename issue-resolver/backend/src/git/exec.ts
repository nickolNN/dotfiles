import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { messageOf } from '../util/errors';

const execFileAsync = promisify(execFile);

export interface GitExecOptions {
  cwd?: string;
  maxBuffer: number;
  windowsHide: boolean;
  timeout: number;
}

export type GitExecFile = (
  file: string,
  args: string[],
  options: GitExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export const defaultGitExecFile: GitExecFile = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, options);
  return { stdout: String(stdout), stderr: String(stderr) };
};

export function maskCredentialArgs(args: string[]): string[] {
  return args.map((arg) =>
    arg.startsWith('credential.helper=')
      ? arg.replace(/password=[^;"]+/, 'password=***')
      : arg,
  );
}

export const GIT_TIMEOUT_ENV = 'GIT_TIMEOUT_MS';
export const GIT_CLONE_TIMEOUT_ENV = 'GIT_CLONE_TIMEOUT_MS';

export function describeGitError(
  error: unknown,
  timeoutMs: number,
  args: string[],
  timeoutEnv: string = GIT_TIMEOUT_ENV,
): Error {
  const detail = error as { killed?: boolean; signal?: string | null } | null;
  if (detail?.killed) {
    return new Error(
      `git ${maskCredentialArgs(args).join(' ')} timed out after ${timeoutMs}ms` +
        (detail.signal ? ` (signal ${detail.signal})` : '') +
        ` — увеличить таймаут: ${timeoutEnv}`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function isNothingToCommitError(error: unknown): boolean {
  const message = messageOf(error);
  return /nothing (added )?to commit/i.test(message);
}

export interface GitContext {
  exec: GitExecFile;
  timeoutMs: number;
  transferTimeoutMs: number;
  git(args: string[], cwd?: string): Promise<string>;
  transfer(args: string[], cwd?: string): Promise<string>;
}

export function createGitContext(
  exec: GitExecFile,
  timeoutMs: number,
  transferTimeoutMs: number = timeoutMs,
): GitContext {
  const run = async (
    args: string[],
    cwd: string | undefined,
    limitMs: number,
    timeoutEnv: string,
  ): Promise<string> => {
    try {
      const { stdout } = await exec('git', args, {
        cwd,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        timeout: limitMs,
      });
      return stdout;
    } catch (error) {
      throw describeGitError(error, limitMs, args, timeoutEnv);
    }
  };

  return {
    exec,
    timeoutMs,
    transferTimeoutMs,
    git: (args, cwd) => run(args, cwd, timeoutMs, GIT_TIMEOUT_ENV),
    transfer: (args, cwd) =>
      run(args, cwd, transferTimeoutMs, GIT_CLONE_TIMEOUT_ENV),
  };
}