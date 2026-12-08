import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ pid: 4242 })),
}));

import { spawn } from 'node:child_process';
import { killProcessTree, spawnRpcSession } from '../src/pi/rpc-spawn';

function fakeChild(pid: number | undefined, killed = false): ChildProcess {
  return { pid, killed, kill: vi.fn() } as unknown as ChildProcess;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(spawn).mockClear();
});

describe('killProcessTree', () => {
  it('signals the whole process group so delegated children die too', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const child = fakeChild(4242);

    killProcessTree(child, 'SIGKILL');

    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('falls back to the single process when the group is gone', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('ESRCH');
    });
    const child = fakeChild(4242);

    killProcessTree(child, 'SIGTERM');

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('does not signal a process it already killed', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('ESRCH');
    });
    const child = fakeChild(4242, true);

    killProcessTree(child, 'SIGTERM');

    expect(child.kill).not.toHaveBeenCalled();
  });

  it('handles a child that never got a pid', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const child = fakeChild(undefined);

    killProcessTree(child, 'SIGKILL');

    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('step spawn', () => {
  it('makes the local step a group leader so its children are reachable', () => {
    spawnRpcSession({
      transport: 'local',
      piCommand: 'pi',
      piArgs: [],
      containerName: 'container-1',
      options: {},
    });

    const options = vi.mocked(spawn).mock.calls[0][2] as { detached?: boolean };
    expect(options.detached).toBe(true);
  });
});
