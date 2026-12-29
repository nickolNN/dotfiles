import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHILD_EXCLUDED_TOOLS,
  discoverAgents,
} from '../../../common/pi/extensions/subagent/agents';
import { writeChildRoster } from '../src/pi/child-agents';

const ENV_KEYS = [
  'PI_SUBAGENT_ALLOW',
  'PI_SUBAGENT_ROSTER_DIR',
  'PI_CODING_AGENT_DIR',
] as const;

let saved: Record<string, string | undefined> = {};
let root: string;
let cwd: string;
let rosterDir: string;
let agentDir: string;

function agentFile(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: ${name} child\n---\n\nYou are ${name}.\n`,
    'utf-8',
  );
}

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  root = mkdtempSync(join(tmpdir(), 'roster-gate-'));
  cwd = join(root, 'issue-1');
  rosterDir = join(root, '.child-roster');
  agentDir = join(root, 'agent');
  mkdirSync(cwd, { recursive: true });
  agentFile(rosterDir, 'ir-viewer');
  agentFile(rosterDir, 'ir-worker');
  agentFile(join(agentDir, 'agents'), 'scout');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SUBAGENT_ROSTER_DIR = rosterDir;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('subagent roster reaches a step agent without a trust dialog', () => {
  it('loads the operator roster as user-owned, so the confirm gate cannot select it', () => {
    process.env.PI_SUBAGENT_ALLOW = 'ir-viewer,ir-worker';

    const discovery = discoverAgents(cwd, 'user');

    expect(discovery.agents.map((agent) => agent.name).sort()).toEqual([
      'ir-viewer',
      'ir-worker',
    ]);
    expect(discovery.agents.every((agent) => agent.source === 'user')).toBe(true);
  });

  it('loads the roster even under project scope, still user-owned', () => {
    const discovery = discoverAgents(cwd, 'project');

    expect(discovery.agents.map((agent) => agent.name).sort()).toEqual([
      'ir-viewer',
      'ir-worker',
    ]);
    expect(discovery.agents.every((agent) => agent.source === 'user')).toBe(true);
  });

  it('keeps a repo-controlled agent project-owned, so the gate still guards it', () => {
    agentFile(join(cwd, '.pi', 'agents'), 'rogue');

    const discovery = discoverAgents(cwd, 'both');
    const rogue = discovery.agents.find((agent) => agent.name === 'rogue');

    expect(rogue?.source).toBe('project');
    expect(discovery.projectAgentsDir).toBe(join(cwd, '.pi', 'agents'));
  });

  it('never reaches an ancestor roster when the task has none of its own', () => {
    agentFile(join(root, '.pi', 'agents'), 'ancestor');
    process.env.PI_SUBAGENT_ALLOW = 'ir-viewer';

    const names = discoverAgents(cwd, 'user').agents.map((agent) => agent.name);

    expect(names).toEqual(['ir-viewer']);
    expect(names).not.toContain('ancestor');
  });
});

describe('a child can neither delegate further nor ask the human', () => {
  it('excludes every dialog-raising and delegating tool', () => {
    for (const tool of ['subagent', 'question', 'round', 'goal_*', 'room_*']) {
      expect(CHILD_EXCLUDED_TOOLS).toContain(tool);
    }
  });
});

describe('the roster the engine writes is parseable', () => {
  it('discovers every rendered child through the real frontmatter parser', async () => {
    const written = await writeChildRoster(join(root, 'real'));
    process.env.PI_SUBAGENT_ROSTER_DIR = written;

    const names = discoverAgents(cwd, 'user')
      .agents.map((agent) => agent.name)
      .filter((name) => name.startsWith('ir-'))
      .sort();

    expect(names).toEqual([
      'ir-recon',
      'ir-spec',
      'ir-standards',
      'ir-viewer',
      'ir-worker',
    ]);
  });
});

describe('PI_SUBAGENT_ALLOW is a ceiling', () => {
  it('hides every name outside the list', () => {
    process.env.PI_SUBAGENT_ALLOW = 'ir-viewer';

    const names = discoverAgents(cwd, 'both').agents.map((agent) => agent.name);

    expect(names).toEqual(['ir-viewer']);
  });

  it('allows nothing when set to an empty value', () => {
    process.env.PI_SUBAGENT_ALLOW = '';

    expect(discoverAgents(cwd, 'both').agents).toEqual([]);
  });

  it('cannot be widened by a caller asking for another scope', () => {
    process.env.PI_SUBAGENT_ALLOW = 'ir-viewer';
    agentFile(join(cwd, '.pi', 'agents'), 'rogue');

    for (const scope of ['user', 'project', 'both'] as const) {
      expect(discoverAgents(cwd, scope).agents.map((a) => a.name)).toEqual([
        'ir-viewer',
      ]);
    }
  });

  it('leaves the full roster visible when unset', () => {
    const names = discoverAgents(cwd, 'user').agents.map((agent) => agent.name).sort();

    expect(names).toEqual(['ir-viewer', 'ir-worker', 'scout']);
  });
});