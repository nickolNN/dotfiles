import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { TaskStatus } from '@issue-resolver/shared';
import { createDb } from '../src/db/client';
import { issues } from '../src/db/schema';
import { toIssue } from '../src/issues/mapper';
import { isProcessAlive, stopDevServerProcess } from '../src/workflow/dev-server';

const NOW = '2026-06-01T00:00:00.000Z';

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // уже завершён
    }
  }
});

function spawnSh(command: string): ChildProcess {
  const child = spawn('/bin/sh', ['-c', command], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  children.push(child);
  return child;
}

function procState(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 1).trim().charAt(0);
  } catch {
    return null;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

function zombiePid(): number | null {
  if (!existsSync('/proc')) return null;
  const child = spawnSh('exit 0');
  const pid = child.pid ?? 0;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (procState(pid) === 'Z') return pid;
  }
  return null;
}

describe('isProcessAlive — признак живости dev-сервера', () => {
  it('живой процесс, заблокированный на stdin, считается живым', async () => {
    const child = spawnSh('read _');
    const pid = child.pid ?? 0;

    expect(await waitFor(() => existsSync(`/proc/${pid}`) && isProcessAlive(pid))).toBe(
      true,
    );

    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('зомби не считается живым', () => {
    const pid = zombiePid();
    if (pid === null) {
      expect(existsSync('/proc')).toBe(false);
      return;
    }

    expect(procState(pid)).toBe('Z');
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('несуществующий, нулевой и отрицательный pid не живые', () => {
    expect(isProcessAlive(2 ** 30)).toBe(false);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });

  it('стоп по нулевому pid не посылает сигнал собственной группе', async () => {
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    await stopDevServerProcess(0, '/tmp');
    await stopDevServerProcess(-1, '/tmp');

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('стоп по чужому pid с cwd вне рабочей папки не сигналит', async () => {
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    await stopDevServerProcess(process.pid, '/tmp/some-other-workspace');

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('toIssue — санитайз dev_server_pid в пути чтения', () => {
  function seedIssueWithPid(pid: number | null, port: number | null) {
    const db = createDb(':memory:');
    const issueId = randomUUID();
    db.insert(issues)
      .values({
        id: issueId,
        title: 'Санитайз сохранённого pid',
        jira_issue_url: null,
        pipeline_steps: ['resolve'],
        container_name: null,
        status: TaskStatus.completed,
        dev_server_port: port,
        dev_server_pid: pid,
        created_at: NOW,
        updated_at: NOW,
      })
      .run();
    const row = db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .get();
    if (!row) {
      throw new Error('issue row was not seeded');
    }
    return { db, row };
  }

  it('несуществующий pid обнуляет пару', () => {
    const { db, row } = seedIssueWithPid(2 ** 30, 5151);

    const issue = toIssue(db, row, '/tmp');

    expect(issue.dev_server_pid).toBeNull();
    expect(issue.dev_server_port).toBeNull();
  });

  it('зомби-pid обнуляет пару', () => {
    const pid = zombiePid();
    if (pid === null) {
      expect(existsSync('/proc')).toBe(false);
      return;
    }

    const { db, row } = seedIssueWithPid(pid, 5152);
    const issue = toIssue(db, row, '/tmp');

    expect(procState(pid)).toBe('Z');
    expect(issue.dev_server_pid).toBeNull();
    expect(issue.dev_server_port).toBeNull();
  });

  it('живой pid отдаётся дословно, пара сохраняется', async () => {
    const child = spawnSh('read _');
    const pid = child.pid ?? 0;
    expect(
      await waitFor(() => existsSync(`/proc/${pid}`) && isProcessAlive(pid)),
    ).toBe(true);

    const { db, row } = seedIssueWithPid(pid, 5153);
    const issue = toIssue(db, row, '/tmp');

    expect(issue.dev_server_pid).toBe(pid);
    expect(issue.dev_server_port).toBe(5153);
  });
});
