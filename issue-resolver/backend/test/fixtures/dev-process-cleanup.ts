import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { isDevPortFree, PORT_RANGE_START } from '../../src/port-allocator';

export function killGroup(pid: number): void {
  if (pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      void error;
    }
  }
}

const trackedChildren = new Map<number, ChildProcess>();
const trackedListeners: Server[] = [];
export const portsFreeAtStart: number[] = [];
const PORT_WINDOW_SIZE = 20;

export function trackChild<T extends ChildProcess>(child: T): T {
  const pid = child.pid ?? 0;
  if (pid > 0) {
    trackedChildren.set(pid, child);
    child.once('exit', () => trackedChildren.delete(pid));
  }
  return child;
}

export function trackListener<T extends Server>(server: T): T {
  trackedListeners.push(server);
  return server;
}

export async function drainChildren(): Promise<void> {
  await Promise.all(
    [...trackedChildren.values()].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 1000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          killGroup(child.pid ?? 0);
        }),
    ),
  );
  trackedChildren.clear();
}

export async function drainListeners(): Promise<void> {
  await Promise.all(
    trackedListeners.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    ),
  );
}

function pidFilesUnder(dir: string): string[] {
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...pidFilesUnder(path));
    else if (entry.name === '.dev-server.pid') found.push(path);
  }
  return found;
}

export function killRecordedDevServers(roots: string[]): void {
  for (const root of roots) {
    for (const file of pidFilesUnder(root)) {
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) killGroup(pid);
    }
  }
}

export async function portsStillBusy(deadlineMs = 2000): Promise<number[]> {
  const deadline = Date.now() + deadlineMs;
  let busy: number[] = [];
  for (;;) {
    busy = [];
    for (const port of portsFreeAtStart) {
      if (!(await isDevPortFree(port))) busy.push(port);
    }
    if (busy.length === 0 || Date.now() >= deadline) return busy;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function freePortsInWindow(): Promise<number[]> {
  const free: number[] = [];
  for (let index = 0; index < PORT_WINDOW_SIZE; index += 1) {
    const port = PORT_RANGE_START + index;
    if (await isDevPortFree(port)) free.push(port);
  }
  return free;
}
