import type { ChildProcess } from 'node:child_process';
import { PipelineStep } from '@issue-resolver/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { questionAllowed } from '../../../pi/extensions/question';
import { childRosterDirFor, stepChildAllow } from '../src/pi/child-agents';
import type { PiRunOptions } from '../src/pi/runner';
import { spawnRpcSession } from '../src/pi/rpc-spawn';
import {
  readOnlyStep,
  roundStep,
  stepExcludeTools,
  stepSkills,
} from '../src/pi/tool-policy';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

import { spawn } from 'node:child_process';

const spawnMock = vi.mocked(spawn);

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockReturnValue({} as ChildProcess);
});

function optionsFor(step: PipelineStep, autonomous: boolean): PiRunOptions {
  return {
    cwd: '/workspaces/issue-1',
    skills: stepSkills(step),
    excludeTools: stepExcludeTools(),
    readOnly: readOnlyStep(step),
    round: roundStep(step) && !autonomous,
    autonomous,
    childAllow: stepChildAllow(step),
    childRosterDir: childRosterDirFor('/workspaces'),
    issueId: 'issue-1',
  };
}

function launch(step: PipelineStep, autonomous: boolean, transport: 'local' | 'docker') {
  spawnMock.mockClear();
  spawnRpcSession({
    transport,
    piCommand: 'pi',
    piArgs: [],
    containerName: 'issue-resolver-issue-1',
    options: optionsFor(step, autonomous),
  });
  const call = spawnMock.mock.calls[0];
  const args = call[1] as string[];
  const options = call[2] as { env?: NodeJS.ProcessEnv };
  const env: NodeJS.ProcessEnv = { ...(options.env ?? {}) };
  for (const [index, arg] of args.entries()) {
    if (arg !== '-e') continue;
    const pair = args[index + 1] ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return { args, env };
}

const STEPS = Object.values(PipelineStep);

describe('a non-interactive step cannot ask the human anything', () => {
  it('registers the question tool only for interactive refine, on both transports', () => {
    for (const transport of ['local', 'docker'] as const) {
      for (const step of STEPS) {
        for (const autonomous of [false, true]) {
          const { env } = launch(step, autonomous, transport);
          const expected = step === PipelineStep.refine && !autonomous;
          expect(
            questionAllowed(env),
            `${transport} ${step} autonomous=${autonomous}`,
          ).toBe(expected);
        }
      }
    }
  });

  it('loads the round editor only for interactive refine', () => {
    for (const transport of ['local', 'docker'] as const) {
      for (const step of STEPS) {
        for (const autonomous of [false, true]) {
          const { args } = launch(step, autonomous, transport);
          const hasRound = args.some((arg) => arg.includes('round-extension'));
          expect(
            hasRound,
            `${transport} ${step} autonomous=${autonomous}`,
          ).toBe(step === PipelineStep.refine && !autonomous);
        }
      }
    }
  });

  it('never hands a step a project-scoped roster, which would raise a trust dialog', () => {
    for (const transport of ['local', 'docker'] as const) {
      for (const step of STEPS) {
        const { env } = launch(step, false, transport);
        expect(env.PI_SUBAGENT_SCOPE, `${transport} ${step}`).toBe('user');
        expect(env.PI_SUBAGENT_ALLOW, `${transport} ${step}`).toBe(stepChildAllow(step));
        expect(env.PI_SUBAGENT_ROSTER_DIR, `${transport} ${step}`).toBe(
          childRosterDirFor('/workspaces'),
        );
      }
    }
  });

  it('keeps memory tools out of every step', () => {
    for (const step of STEPS) {
      const { args } = launch(step, false, 'local');
      const index = args.indexOf('--exclude-tools');
      expect(index, step).toBeGreaterThan(-1);
      expect(args[index + 1], step).toContain('memory_*');
    }
  });
});