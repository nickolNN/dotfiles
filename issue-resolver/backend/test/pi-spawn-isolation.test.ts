import { afterEach, describe, expect, it } from 'vitest';
import { PROBE_ARGS } from '../src/pi/models-probe';
import { issueSessionDir } from '../src/pi/session-paths';
import { sessionArgs } from '../src/pi/rpc-spawn';

const ENV_KEYS = [
  'PI_SESSION_DIR',
  'PI_CODING_AGENT_DIR',
  'PI_STEP_SESSION_DIR',
  'ISSUE_RESOLVER_AGENT_VERBOSE',
] as const;

const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('sessionArgs — ресурсы шага решаются командной строкой', () => {
  it('MCP остаётся включённым при любой политике инструментов', () => {
    expect(sessionArgs({})).not.toContain('--no-mcp');
    expect(sessionArgs({ tools: ['read', 'bash'] })).not.toContain('--no-mcp');
    expect(sessionArgs({ excludeTools: ['room_*'] })).not.toContain('--no-mcp');
    expect(sessionArgs({ readOnly: true })).not.toContain('--no-mcp');
  });

  it('--approve есть при любой политике инструментов', () => {
    expect(sessionArgs({})).toContain('--approve');
    expect(sessionArgs({ tools: ['read', 'bash'] })).toContain('--approve');
    expect(sessionArgs({})).not.toContain('--no-approve');
  });

  it('--approve есть у guarded и round шага', () => {
    expect(sessionArgs({ readOnly: true })).toContain('--approve');
    expect(sessionArgs({ round: true })).toContain('--approve');
  });

  it('шаг не гасит built-in extensions: в них живут codemode и skill', () => {
    const policies = [
      {},
      { tools: ['read', 'bash'] },
      { excludeTools: ['room_*'] },
      { readOnly: true },
      { round: true },
    ];

    for (const policy of policies) {
      expect(sessionArgs(policy)).not.toContain('--no-extensions');
    }
  });
});

describe('PROBE_ARGS — пробник моделей отказывается от ресурсов репозитория', () => {
  it('--no-approve есть и у пробника', () => {
    expect(PROBE_ARGS).toContain('--no-approve');
  });

  it('--no-mcp остаётся: пробник не должен видеть MCP-серверы', () => {
    expect(PROBE_ARGS).toContain('--no-mcp');
  });

  it('пробник не загружает расширения и не открывает сессию', () => {
    expect(PROBE_ARGS).toContain('--no-extensions');
    expect(PROBE_ARGS).toContain('--no-session');
  });
});

describe('issueSessionDir — корень сессий', () => {
  it('PI_SESSION_DIR задаёт корень', () => {
    process.env.PI_SESSION_DIR = '/ir-sessions';

    expect(issueSessionDir('b'.repeat(24))).toBe(
      `/ir-sessions/issue-${'b'.repeat(24)}`,
    );
  });

  it('без PI_SESSION_DIR — <configDir>/sessions', () => {
    delete process.env.PI_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = '/srv/pi-agent';

    expect(issueSessionDir('c'.repeat(24))).toBe(
      `/srv/pi-agent/sessions/issue-${'c'.repeat(24)}`,
    );
  });
});
