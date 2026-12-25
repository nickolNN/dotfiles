import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendMemoryLogLine,
  memoryLogLine,
  startMemoryLog,
} from '../src/observability/memory-log';

const roots: string[] = [];

function forceGc(): void {
  setFlagsFromString('--expose-gc');
  runInNewContext('gc')();
}

function tempPath(name: string): string {
  const root = mkdtempSync(join(tmpdir(), 'issue-resolver-memory-log-'));
  roots.push(root);
  return join(root, name);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('memoryLogLine', () => {
  it('даёт одну JSON-строку с полями памяти и ISO-временем', () => {
    const line = memoryLogLine();
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trimEnd().includes('\n')).toBe(false);
    const sample = JSON.parse(line);
    expect(Object.keys(sample).sort()).toEqual(
      ['activeHandles', 'arrayBuffers', 'external', 'heapTotal', 'heapUsed', 'rss', 'ts'].sort(),
    );
    expect(new Date(sample.ts).toISOString()).toBe(sample.ts);
    const numeric = ['heapUsed', 'heapTotal', 'rss', 'external', 'arrayBuffers', 'activeHandles'];
    for (const key of numeric) {
      expect(typeof sample[key]).toBe('number');
      expect(sample[key]).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('appendMemoryLogLine', () => {
  it('ротирует на maxBytes и хранит только два файла', () => {
    const path = tempPath('mem.log');
    const line = memoryLogLine();
    const maxBytes = line.length * 4;
    for (let i = 0; i < 40; i += 1) {
      appendMemoryLogLine(path, line, maxBytes);
    }
    expect(readdirSync(join(path, '..')).sort()).toEqual(['mem.log', 'mem.log.1']);
    expect(statSync(path).size).toBeLessThan(maxBytes);
    expect(statSync(`${path}.1`).size).toBeLessThan(maxBytes);
    for (const written of readFileSync(path, 'utf8').trimEnd().split('\n')) {
      expect(() => JSON.parse(written)).not.toThrow();
    }
  });

  it('не накапливает память при записи тысяч строк', () => {
    const path = tempPath('mem.log');
    const line = memoryLogLine();
    const count = 20_000;
    forceGc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < count; i += 1) {
      appendMemoryLogLine(path, line, 1024 * 1024 * 1024);
    }
    forceGc();
    const growth = process.memoryUsage().heapUsed - before;
    expect(growth).toBeLessThan((line.length * count) / 2);
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toHaveLength(count);
  });
});

describe('startMemoryLog', () => {
  it('пишет по таймеру, не держит процесс и останавливается чисто', async () => {
    const path = tempPath('mem.log');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const handle = startMemoryLog({ path, intervalMs: 5 });
    const timer = setIntervalSpy.mock.results[0]?.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    setIntervalSpy.mockRestore();
    await vi.waitFor(() => expect(existsSync(path)).toBe(true));
    handle.stop();
    const size = statSync(path).size;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(statSync(path).size).toBe(size);
  });

  it('циклы start/stop не оставляют живых таймеров', () => {
    const liveTimeouts = () =>
      process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
    const baseline = liveTimeouts();
    for (let i = 0; i < 10; i += 1) {
      startMemoryLog({ path: tempPath('mem.log'), intervalMs: 1000 }).stop();
    }
    expect(liveTimeouts()).toBe(baseline);
  });
});