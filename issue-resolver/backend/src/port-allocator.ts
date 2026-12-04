import { createServer } from 'node:net';

const MANAGED_RANGE_START = 5100;
const MANAGED_RANGE_END = 5299;
const PROCESS_WINDOW_SLOTS = 8;
const PROCESS_WINDOW_WIDTH = 25;
const MIN_BINDABLE_PORT = 1024;
const MAX_BINDABLE_PORT = 65535;
const ENV_RANGE_START = 'ISSUE_RESOLVER_PORT_RANGE_START';
const ENV_RANGE_END = 'ISSUE_RESOLVER_PORT_RANGE_END';

export type DevPortWindow = {
  readonly start: number;
  readonly end: number;
};

const issuePorts = new Map<string, Set<number>>();

const portOwner = new Map<number, string>();

function residue(pid: number, modulus: number): number {
  if (!Number.isFinite(pid)) return 0;
  return Math.abs(Math.trunc(pid)) % modulus;
}

function managedSpanSize(): number {
  return MANAGED_RANGE_END - MANAGED_RANGE_START + 1;
}

function assertManagedTiling(): void {
  const covered = PROCESS_WINDOW_SLOTS * PROCESS_WINDOW_WIDTH;
  if (covered !== managedSpanSize()) {
    throw new Error(
      `Окна аллокатора не покрывают управляемый диапазон: ` +
        `${PROCESS_WINDOW_SLOTS} × ${PROCESS_WINDOW_WIDTH} = ${covered}, ` +
        `а ${MANAGED_RANGE_START}–${MANAGED_RANGE_END} = ${managedSpanSize()}`,
    );
  }
}

export function portWindowForPid(pid: number): DevPortWindow {
  const slot = residue(pid, PROCESS_WINDOW_SLOTS);
  const start = MANAGED_RANGE_START + slot * PROCESS_WINDOW_WIDTH;
  return {
    start,
    end: Math.min(start + PROCESS_WINDOW_WIDTH - 1, MANAGED_RANGE_END),
  };
}

function parseRangePort(raw: string | undefined): number | null {
  const text = raw?.trim() ?? '';
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  if (port < MIN_BINDABLE_PORT || port > MAX_BINDABLE_PORT) return null;
  return port;
}

export function portWindowFromEnv(
  env: NodeJS.ProcessEnv,
): DevPortWindow | null {
  const start = parseRangePort(env[ENV_RANGE_START]);
  const end = parseRangePort(env[ENV_RANGE_END]);
  if (start === null || end === null || end < start) return null;
  return { start, end };
}

function rawRangePort(raw: string | undefined): string {
  const text = raw?.trim() ?? '';
  return text.length === 0 ? '<пусто>' : JSON.stringify(text);
}

export function devPortWindowDescription(): string {
  const managed = `управляемый диапазон ${MANAGED_RANGE_START}–${MANAGED_RANGE_END}`;  const override = portWindowFromEnv(process.env);
  if (override !== null) {
    return `окно ${override.start}–${override.end}, источник ${ENV_RANGE_START}/${ENV_RANGE_END}, ${managed}`;
  }
  return `окно ${PORT_RANGE_START}–${PORT_RANGE_END}, слот pid % ${PROCESS_WINDOW_SLOTS} = ${residue(process.pid, PROCESS_WINDOW_SLOTS)}, источник pid, ${managed}`;
}

const overrideWindow = portWindowFromEnv(process.env);

assertManagedTiling();

const activeWindow = overrideWindow ?? portWindowForPid(process.pid);

export const PORT_RANGE_START = activeWindow.start;

export const PORT_RANGE_END = activeWindow.end;

const labelSpan = overrideWindow ?? {
  start: MANAGED_RANGE_START,
  end: MANAGED_RANGE_END,
};

export const PORT_RANGE_LABEL = `${labelSpan.start}–${labelSpan.end}`;

export function devPortExhaustedMessage(externalBusy: number): string {
  const size = PORT_RANGE_END - PORT_RANGE_START + 1;
  const owned = size - externalBusy;
  return (
    `Нет свободных dev-портов: ${devPortWindowDescription()} — ` +
    `окно исчерпано: ${owned} у активных задач, ${externalBusy} занято извне. ` +
    `Сдвинь окно переменными ${ENV_RANGE_START}/${ENV_RANGE_END}.`
  );
}

const declaredOverride =
  (process.env[ENV_RANGE_START]?.trim().length ?? 0) > 0 ||
  (process.env[ENV_RANGE_END]?.trim().length ?? 0) > 0;

if (declaredOverride && overrideWindow === null) {
  console.error(
    `Переопределение диапазона dev-портов проигнорировано: ` +
      `${ENV_RANGE_START}=${rawRangePort(process.env[ENV_RANGE_START])}, ` +
      `${ENV_RANGE_END}=${rawRangePort(process.env[ENV_RANGE_END])}; ` +
      `работаю в окне процесса — ${devPortWindowDescription()}`,
  );
}

if (!process.env.VITEST) {
  console.log(`Диапазон dev-портов: ${devPortWindowDescription()}`);
}

export async function isDevPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

export async function allocateDevPort(
  issueId: string,
  claimedPorts: Iterable<number> = [],
): Promise<number> {
  const claimed = new Set(claimedPorts);
  let externalBusy = 0;
  for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port++) {
    if (portOwner.has(port) || claimed.has(port)) continue;
    if (await isDevPortFree(port)) {
      claimPort(issueId, port);
      return port;
    }
    externalBusy += 1;
  }

  throw new Error(devPortExhaustedMessage(externalBusy));
}

export async function reserveDevPort(
  issueId: string,
  port: number,
  claimedPorts: Iterable<number> = [],
): Promise<boolean> {
  const owner = portOwner.get(port);
  if (owner !== undefined && owner !== issueId) return false;
  if (new Set(claimedPorts).has(port)) return false;
  if (!(await isDevPortFree(port))) return false;
  claimPort(issueId, port);
  return true;
}

function claimPort(issueId: string, port: number): void {
  const set = issuePorts.get(issueId) ?? new Set<number>();
  set.add(port);
  issuePorts.set(issueId, set);
  portOwner.set(port, issueId);
}

export function releaseIssueDevPorts(issueId: string): void {
  const set = issuePorts.get(issueId);
  if (set) {
    for (const port of set) {
      portOwner.delete(port);
    }
    issuePorts.delete(issueId);
  }
}

export function resetPortAllocator(): void {
  issuePorts.clear();
  portOwner.clear();
}
