import { describe, expect, it } from 'vitest';
import { stepAgentEnv } from '../src/pi/rpc-runner';
import { guardsDir } from '../src/pi/rpc-spawn';

describe('stepAgentEnv', () => {
  it('не наследует идентичность сессии и модель запускающего', () => {
    const env = stepAgentEnv(
      {
        PATH: '/usr/bin',
        PI_CODING_AGENT_DIR: '/home/agent/.pi/agent',
        PI_SESSION_FILE: '/home/agent/.pi/agent/sessions/foreign.jsonl',
        PI_SESSION_ID: '01a17c93',
        PI_SESSION_NAME: 'launcher',
        PI_MODEL: 'deepseek-v4.1-flash',
        PI_PROVIDER: 'custom',
      },
      'issue-123',
    );

    expect(env.PI_SESSION_FILE).toBeUndefined();
    expect(env.PI_SESSION_ID).toBeUndefined();
    expect(env.PI_SESSION_NAME).toBeUndefined();
    expect(env.PI_MODEL).toBeUndefined();
    expect(env.PI_PROVIDER).toBeUndefined();
    expect(env.PI_CODING_AGENT_DIR).toBe('/home/agent/.pi/agent');
    expect(env.PATH).toBe(`${guardsDir()}:/usr/bin`);
    expect(env.PI_AGENT_ROOM).toBe('issue-123');
  });

  it('не мутирует исходный env и не наследует комнату запускающего', () => {
    const base = { PI_SESSION_FILE: '/tmp/s.jsonl', PI_AGENT_ROOM: 'dotfiles' };

    const env = stepAgentEnv(base);

    expect(base.PI_SESSION_FILE).toBe('/tmp/s.jsonl');
    expect(env.PI_SESSION_FILE).toBeUndefined();
    expect(env.PI_AGENT_ROOM).toBeUndefined();
  });

  it('не ходит в pi.dev: каталог и версия отключены', () => {
    const env = stepAgentEnv({ PATH: '/usr/bin' });

    expect(env.PI_OFFLINE).toBe('1');
    expect(env.PI_SKIP_VERSION_CHECK).toBe('1');
  });

  it('не ограничивает одиночный шаг и держит потолок детей в окружении', () => {
    const env = stepAgentEnv({ PATH: '/usr/bin' });

    expect(env.PI_SUBAGENT_MAX_CONCURRENCY).toBe('4');
  });

  it('берёт детей из operator-owned ростера, а не из project-каталога задачи', () => {
    const env = stepAgentEnv(
      { PATH: '/usr/bin' },
      'issue-1',
      undefined,
      undefined,
      2,
      'ir-viewer,ir-recon',
      '/workspaces/.child-roster',
    );

    expect(env.PI_SUBAGENT_SCOPE).toBe('user');
    expect(env.PI_SUBAGENT_ALLOW).toBe('ir-viewer,ir-recon');
    expect(env.PI_SUBAGENT_ROSTER_DIR).toBe('/workspaces/.child-roster');
    expect(env.PI_SUBAGENT_MAX_CONCURRENCY).toBe('2');
  });

  it('без явного списка не даёт ни одного ребёнка и не наследует чужой ростер', () => {
    const env = stepAgentEnv({
      PATH: '/usr/bin',
      PI_SUBAGENT_ALLOW: 'ir-worker',
      PI_SUBAGENT_ROSTER_DIR: '/tmp/foreign',
    });

    expect(env.PI_SUBAGENT_ALLOW).toBe('');
    expect(env.PI_SUBAGENT_ROSTER_DIR).toBeUndefined();
  });

  it('autonomous refine выставляет PI_REFINE_AUTONOMOUS, интерактивный — нет', () => {
    const autonomous = stepAgentEnv(
      { PATH: '/usr/bin' },
      'issue-1',
      'refine:grilling',
      true,
    );
    expect(autonomous.PI_REFINE_AUTONOMOUS).toBe('1');

    const interactive = stepAgentEnv(
      { PATH: '/usr/bin' },
      'issue-1',
      'refine:grilling',
    );
    expect(interactive.PI_REFINE_AUTONOMOUS).toBeUndefined();
  });
});
