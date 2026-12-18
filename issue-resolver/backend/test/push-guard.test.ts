import { describe, expect, it } from 'vitest';
import pushGuard, {
  pushViolation,
  type PushGuardPi,
} from '../src/pi/push-guard-extension';
import {
  pushGuardExtensionPath,
  sessionArgs,
  stepAgentEnv,
} from '../src/pi/rpc-spawn';
import type { PiRunOptions } from '../src/pi/runner';

const BLOCKED = [
  'git push',
  'git push origin feature/x',
  'git push --force-with-lease origin HEAD',
  'git -C /repo push',
  'git -c user.name=x push',
  'git --no-pager push',
  'git --git-dir=/r/.git push',
  'cd repo && git push',
  'git add -A; git commit -m x; git push',
  'git status | tee log && git push origin dev',
  'echo $(git push origin dev)',
  'echo `git push`',
  'sh -c "git push origin dev"',
  "bash -c 'cd repo && git push'",
  'nohup git push &',
  'timeout 30 git push',
  'FOO=1 git push',
  '/usr/bin/git push',
  'git-push origin dev',
  'echo origin | xargs git push',
  'eval "git push"',
  'echo "$(git push origin dev)"',
  'echo "`git push`"',
  'echo "ok $(git push) ok"',
  'echo "$(echo "$(git push)")"',
  "echo \"it's $(git push) here\"",
  "echo 'literal' \"$(git push)\"",
  'echo "$(echo \')\' ; git push)"',
];

const ALLOWED = [
  'git status',
  'git commit -m "push"',
  'git fetch origin',
  'git log --oneline origin/dev..HEAD',
  'git diff origin/dev',
  'git tag v1',
  'git branch -a',
  'echo "git push"',
  "grep -r 'git push' .",
  'yarn test',
  'git pusher',
  'git remote -v',
  "echo '$(git push)'",
  "echo '`git push`'",
  'echo \\$(git push)',
  'echo "\\$(git push)"',
  'echo \\`git push\\`',
  'echo \'ok "$(git push)"\'',
  'echo "push $(git status)"',
];

describe('pushViolation', () => {
  it.each(BLOCKED)('блокирует %s', (command) => {
    expect(pushViolation(command)).not.toBeNull();
  });

  it.each(ALLOWED)('пропускает %s', (command) => {
    expect(pushViolation(command)).toBeNull();
  });
});

type Handler = (event: {
  toolName: string;
  input?: unknown;
}) => { block: true; reason: string } | undefined;

function guardCall(toolName: string, input: unknown): ReturnType<Handler> {
  let handler: Handler | null = null;
  const pi: PushGuardPi = {
    on: (_event, registered) => {
      handler = registered;
    },
  };
  pushGuard(pi);
  if (handler === null) throw new Error('guard did not register');
  return (handler as Handler)({ toolName, input });
}

describe('pushGuard extension', () => {
  it('блокирует bash с push и объясняет, кто пушит', () => {
    const verdict = guardCall('bash', { command: 'git push origin dev' });
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).toContain('engine');
  });

  it('пропускает bash без push и другие инструменты', () => {
    expect(guardCall('bash', { command: 'git status' })).toBeUndefined();
    expect(guardCall('read', { command: 'git push' })).toBeUndefined();
    expect(guardCall('bash', {})).toBeUndefined();
  });
});

describe('push guard подключён к каждому спавну', () => {
  const path = pushGuardExtensionPath();

  it('расширение существует', () => {
    expect(path).not.toBeNull();
  });

  it('sessionArgs несёт его для пишущего и для read-only шага', () => {
    for (const options of [
      { stepRunId: 'run-1' },
      { stepRunId: 'run-1', readOnly: true },
      { stepRunId: 'run-1', round: true },
    ] as PiRunOptions[]) {
      const args = sessionArgs(options);
      const extensions = args.filter(
        (_arg, index) => args[index - 1] === '--extension',
      );
      expect(extensions).toContain(path);
    }
  });

  it('stepAgentEnv отдаёт путь детям subagent', () => {
    const env = stepAgentEnv({ PATH: '/usr/bin' });
    expect(env.PI_PUSH_GUARD_PATH).toBe(path);
  });
});
