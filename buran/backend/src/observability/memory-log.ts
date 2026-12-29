import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';

const LOG_PATH = '/tmp/ir-backend.mem.log';
const INTERVAL_MS = 30_000;
const MAX_BYTES = 5 * 1024 * 1024;

export function memoryLogLine(): string {
  const usage = process.memoryUsage();
  const sample = {
    ts: new Date().toISOString(),
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    rss: usage.rss,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    activeHandles: process.getActiveResourcesInfo().length,
  };
  return `${JSON.stringify(sample)}\n`;
}

export function appendMemoryLogLine(path: string, line: string, maxBytes: number): void {
  if (existsSync(path) && statSync(path).size + line.length >= maxBytes) {
    renameSync(path, `${path}.1`);
  }
  appendFileSync(path, line);
}

export interface MemoryLogHandle {
  stop(): void;
}

export function startMemoryLog(
  options: { path?: string; intervalMs?: number } = {},
): MemoryLogHandle {
  const path = options.path ?? LOG_PATH;
  const timer = setInterval(() => {
    try {
      appendMemoryLogLine(path, memoryLogLine(), MAX_BYTES);
    } catch {
      return undefined;
    }
  }, options.intervalMs ?? INTERVAL_MS);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
  };
}