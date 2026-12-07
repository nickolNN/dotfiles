import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  allocateDevPort,
  type DevPortWindow,
  isDevPortFree,
  portWindowForPid,
  portWindowFromEnv,
  PORT_RANGE_END,
  PORT_RANGE_LABEL,
  PORT_RANGE_START,
  releaseIssueDevPorts,
  reserveDevPort,
  resetPortAllocator,
} from '../src/port-allocator';

const SLOT_COUNT = 8;
const WINDOW_WIDTH = 25;
const ALLOCATOR_MODULE = new URL(
  '../src/port-allocator.ts',
  import.meta.url,
).pathname;

const overridden = portWindowFromEnv(process.env) !== null;

const listeners: Server[] = [];

let portsFreeAtStart: number[] = [];

function squatter(port: number): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.once('listening', () => {
      listeners.push(server);
      resolve(server);
    });
    server.listen(port, '127.0.0.1');
  });
}

async function drainListeners(): Promise<void> {
  await Promise.all(
    listeners.splice(0).map(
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

async function freePorts(from: number, to: number): Promise<number[]> {
  const free: number[] = [];
  for (let port = from; port <= to; port += 1) {
    if (await isDevPortFree(port)) free.push(port);
  }
  return free;
}

function windowOf(pid: number): DevPortWindow {
  return portWindowForPid(pid);
}

function disjointWindow(): DevPortWindow {
  for (const offset of [1, -1, 2, 4]) {
    const window = windowOf(process.pid + offset);
    if (window.end < PORT_RANGE_START || window.start > PORT_RANGE_END) {
      return window;
    }
  }
  throw new Error('Ни один слот не отделён от активного окна');
}

async function portsStillBusy(deadlineMs = 2000): Promise<number[]> {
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

function childEnv(
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base;
}

function runChild(
  env: Record<string, string | undefined>,
  script: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env: childEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ stdout, stderr, code: code ?? -1 }));
  });
}

async function freeRunBase(length: number): Promise<number> {
  for (let probe = 0; probe < 40; probe += 1) {
    const base = await ephemeralPort();
    if (base === null) continue;
    if (length === 1) return base;
    const rest = await freePorts(base + 1, base + length - 1);
    if (rest.length === length - 1) return base;
  }
  throw new Error(`Не найдено ${length} свободных портов подряд`);
}

async function firstFreePort(window: DevPortWindow): Promise<number> {
  const free = await freePorts(window.start, window.end);
  if (free.length === 0) {
    throw new Error(`Окно ${window.start}–${window.end} целиком занято`);
  }
  return free[0];
}

function ephemeralPort(): Promise<number | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.once('listening', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port > 0 ? port : null));
    });
    server.listen(0, '127.0.0.1');
  });
}

const childProbe = (script: string): string =>
  `(${script})().then((r) =>
    process.stdout.write('RESULT:' + JSON.stringify(r) + '\\n'),
  );`;

interface ChildPayload {
  pid: number;
  start: number;
  end: number;
  label: string;
  first: number;
  refusal: string | null;
  description: string;
  a: number;
  b: number;
  c: number;
  d: number;
}

function childJson(stdout: string): ChildPayload {
  const line = stdout
    .split('\n')
    .find((candidate) => candidate.startsWith('RESULT:'));
  if (line === undefined) {
    throw new Error(`В выводе потомка нет строки RESULT: ${stdout.slice(0, 200)}`);
  }
  return JSON.parse(line.slice('RESULT:'.length));
}

function childStartup(stdout: string): string {
  const line = stdout
    .split('\n')
    .find((candidate) => candidate.startsWith('Диапазон dev-портов:'));
  if (line === undefined) {
    throw new Error(`В выводе потомка нет startup-строки: ${stdout.slice(0, 200)}`);
  }
  return line;
}

beforeAll(async () => {
  portsFreeAtStart = await freePorts(PORT_RANGE_START, PORT_RANGE_END);
});

afterEach(async () => {
  resetPortAllocator();
  await drainListeners();
  expect(await portsStillBusy()).toEqual([]);
});

describe('окно аллокатора привязано к процессу', () => {
  it('восемь остатков pid дают непересекающиеся окна шириной 25', () => {
    const windows = Array.from({ length: SLOT_COUNT }, (_, slot) =>
      windowOf(slot),
    );

    for (const window of windows) {
      expect(window.end - window.start + 1).toBe(WINDOW_WIDTH);
    }

    const sorted = [...windows].sort((a, b) => a.start - b.start);
    expect(sorted[0].start).toBe(5100);
    expect(sorted[SLOT_COUNT - 1].end).toBe(5299);
    for (let index = 1; index < sorted.length; index += 1) {
      expect(sorted[index].start).toBe(sorted[index - 1].end + 1);
    }
  });

  it('окно статистическое: соседние pid дают разные окна, pid через 8 — одно и то же', () => {
    const neighbours = Array.from({ length: SLOT_COUNT }, (_, index) =>
      windowOf(900 + index),
    );

    expect(new Set(neighbours.map((window) => window.start)).size).toBe(
      SLOT_COUNT,
    );
    expect(windowOf(900)).toEqual(windowOf(908));
    expect(windowOf(Number.NaN)).toEqual(windowOf(0));
  });

  it.skipIf(overridden)(
    'без override активное окно = окно pid, база не сдвинута на ширину окна',
    () => {
      expect(PORT_RANGE_START).toBe(windowOf(process.pid).start);
      expect(PORT_RANGE_END).toBe(windowOf(process.pid).end);

      const base = windowOf(0).start;
      for (let slot = 0; slot < SLOT_COUNT; slot += 1) {
        expect(windowOf(slot).start - base).toBe(slot * WINDOW_WIDTH);
      }
    },
  );

  it.skipIf(overridden)(
    'без override диапазон в промпте накрывает все слоты, а не одно окно',
    () => {
      expect(PORT_RANGE_LABEL).toBe('5100–5299');
      expect(PORT_RANGE_LABEL).toBe(
        `${windowOf(0).start}–${windowOf(SLOT_COUNT - 1).end}`,
      );
    },
  );

  it('окно процесса не покидает managed-диапазон при любом pid', () => {
    for (const pid of [1, 7, 8, 25, 999, 32768, 4194303, -13]) {
      const window = windowOf(pid);
      expect(window.start).toBeGreaterThanOrEqual(5100);
      expect(window.end).toBeLessThanOrEqual(5299);
      expect(window.end - window.start + 1).toBe(WINDOW_WIDTH);
    }
  });
});

describe('выдача внутри окна процесса', () => {
  it.skipIf(overridden)(
    'первому свободному порту окна соответствует именно он',
    async () => {
      const free = await freePorts(PORT_RANGE_START, PORT_RANGE_END);

      expect(free.length).toBeGreaterThan(0);
      expect(await allocateDevPort('window-base', [])).toBe(free[0]);
    },
  );

  it.skipIf(overridden)(
    'последовательные выдачи идут по свободным портам окна без сдвига на 25',
    async () => {
      const free = await freePorts(PORT_RANGE_START, PORT_RANGE_END);

      expect(free.length).toBeGreaterThanOrEqual(3);
      const issued = [
        await allocateDevPort('series-a', []),
        await allocateDevPort('series-b', []),
        await allocateDevPort('series-c', []),
      ];

      expect(issued).toEqual(free.slice(0, 3));
      expect(issued[1]).toBeGreaterThan(issued[0]);
      expect(issued[2]).toBeGreaterThan(issued[1]);
      for (const port of issued) {
        expect(port).toBeGreaterThanOrEqual(PORT_RANGE_START);
        expect(port).toBeLessThanOrEqual(PORT_RANGE_END);
      }
    },
  );

  it.skipIf(overridden)(
    'живой сквоттер в чужом окне не влияет на выдачу своего',
    async () => {
      const foreign = disjointWindow();

      expect(
        foreign.end < PORT_RANGE_START || foreign.start > PORT_RANGE_END,
      ).toBe(true);

      const foreignFree = await freePorts(foreign.start, foreign.end);

      expect(foreignFree.length).toBeGreaterThan(0);
      const squatted = foreignFree[Math.floor(foreignFree.length / 2)];

      expect(await squatter(squatted)).not.toBeNull();
      expect(await isDevPortFree(squatted)).toBe(false);

      const free = await freePorts(PORT_RANGE_START, PORT_RANGE_END);
      const port = await allocateDevPort('foreign-squatter', []);

      expect(port).toBe(free[0]);
      expect(port).not.toBe(squatted);
    },
  );

  it('освобождённый порт возвращается в пул и выдаётся снова', async () => {
    const first = await allocateDevPort('release-a', []);

    releaseIssueDevPorts('release-a');

    expect(await allocateDevPort('release-b', [])).toBe(first);
  });

  it('reserve и release работают с портом вне активного окна', async () => {
    const stored = await firstFreePort(disjointWindow());

    expect(await reserveDevPort('cross-a', stored, [])).toBe(true);
    expect(await reserveDevPort('cross-b', stored, [])).toBe(false);

    const mine = await allocateDevPort('cross-a', []);

    expect(mine).toBeGreaterThanOrEqual(PORT_RANGE_START);
    expect(mine).toBeLessThanOrEqual(PORT_RANGE_END);

    releaseIssueDevPorts('cross-a');

    expect(await reserveDevPort('cross-b', stored, [])).toBe(true);

    releaseIssueDevPorts('cross-b');
  });

  it.skipIf(overridden)(
    'сквоттер в начале своего окна сдвигает выдачу на шаг, не на ширину',
    async () => {
      const free = await freePorts(PORT_RANGE_START, PORT_RANGE_END);

      expect(free.length).toBeGreaterThanOrEqual(2);
      const blocked = free[0];

      expect(await squatter(blocked)).not.toBeNull();

      const port = await allocateDevPort('stepped', []);

      expect(port).toBeGreaterThan(blocked);
      expect(port).toBeLessThanOrEqual(PORT_RANGE_END);
    },
  );
});

describe('порты, заявленные другими задачами', () => {
  it('выдача пропускает заявленный порт, даже когда он свободен для bind', async () => {
    const free = await freePorts(PORT_RANGE_START, PORT_RANGE_END);

    expect(free.length).toBeGreaterThanOrEqual(2);
    const claimed = free[0];

    expect(await isDevPortFree(claimed)).toBe(true);
    expect(await allocateDevPort('claims-skip', [claimed])).toBe(free[1]);
    expect(await allocateDevPort('claims-absent', [])).toBe(claimed);
  });

  it('заявка вне окна выдачу не сдвигает', async () => {
    const foreign = await firstFreePort(disjointWindow());
    const free = await freePorts(PORT_RANGE_START, PORT_RANGE_END);

    expect(free.length).toBeGreaterThan(0);
    expect(await allocateDevPort('claims-outside', [foreign])).toBe(free[0]);
  });

  it('reserve отказывает заявленному порту и не помечает его своим', async () => {
    const stored = await firstFreePort(disjointWindow());

    expect(await reserveDevPort('claims-first', stored, [stored])).toBe(false);
    expect(await reserveDevPort('claims-first', stored, [])).toBe(true);
  });

  it('исчерпание чужой заявкой считает её активной задачей, а не сквоттером', async () => {
    const base = await freeRunBase(1);

    const result = await runChild(
      {
        ISSUE_RESOLVER_PORT_RANGE_START: String(base),
        ISSUE_RESOLVER_PORT_RANGE_END: String(base),
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        try {
          await m.allocateDevPort('claimed-by-another-task', [${base}]);
        } catch (error) {
          return { refusal: error.message };
        }
        return { refusal: null };
      }`),
    );

    expect(result.code).toBe(0);

    const refusal = childJson(result.stdout).refusal;

    expect(refusal).toContain(`окно ${base}–${base}`);
    expect(refusal).toContain(
      'окно исчерпано: 1 у активных задач, 0 занято извне',
    );
  });
});

describe('override через env', () => {
  it('обе границы задают окно целиком', () => {
    expect(
      portWindowFromEnv({
        ISSUE_RESOLVER_PORT_RANGE_START: '6000',
        ISSUE_RESOLVER_PORT_RANGE_END: '6010',
      }),
    ).toEqual({ start: 6000, end: 6010 });
  });

  it('одна граница без другой окно не задаёт', () => {
    expect(
      portWindowFromEnv({ ISSUE_RESOLVER_PORT_RANGE_START: '6000' }),
    ).toBeNull();
    expect(portWindowFromEnv({ ISSUE_RESOLVER_PORT_RANGE_END: '6010' })).toBeNull();
  });

  it('перевёрнутое окно отбрасывается, однопортное принимается', () => {
    expect(
      portWindowFromEnv({
        ISSUE_RESOLVER_PORT_RANGE_START: '6010',
        ISSUE_RESOLVER_PORT_RANGE_END: '6000',
      }),
    ).toBeNull();
    expect(
      portWindowFromEnv({
        ISSUE_RESOLVER_PORT_RANGE_START: '6000',
        ISSUE_RESOLVER_PORT_RANGE_END: '6000',
      }),
    ).toEqual({ start: 6000, end: 6000 });
  });

  it('некорректное значение игнорируется, пробелы и граница диапазона — нет', () => {
    const invalid = [
      '',
      '   ',
      'abc',
      '0',
      '1023',
      '65536',
      '1e4',
      '-6000',
      '6000.5',
      '6000,6010',
    ];

    for (const raw of invalid) {
      expect(
        portWindowFromEnv({
          ISSUE_RESOLVER_PORT_RANGE_START: raw,
          ISSUE_RESOLVER_PORT_RANGE_END: '6010',
        }),
      ).toBeNull();
    }

    expect(
      portWindowFromEnv({
        ISSUE_RESOLVER_PORT_RANGE_START: ' 6000 ',
        ISSUE_RESOLVER_PORT_RANGE_END: '\t6010\n',
      }),
    ).toEqual({ start: 6000, end: 6010 });
    expect(
      portWindowFromEnv({
        ISSUE_RESOLVER_PORT_RANGE_START: '1024',
        ISSUE_RESOLVER_PORT_RANGE_END: '65535',
      }),
    ).toEqual({ start: 1024, end: 65535 });
  });

  it('пустой env не задаёт окно, активное остаётся окном pid', () => {
    expect(portWindowFromEnv({})).toBeNull();
    if (overridden) return;
    expect(PORT_RANGE_START).toBe(windowOf(process.pid).start);
  });

  it('потомок с однопортовым окном выдаёт его и отказывает второму, не выходя за край', async () => {
    const base = await freeRunBase(1);

    const result = await runChild(
      {
        ISSUE_RESOLVER_PORT_RANGE_START: String(base),
        ISSUE_RESOLVER_PORT_RANGE_END: String(base),
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        const first = await m.allocateDevPort('pin-first');
        let refusal = null;
        try {
          await m.allocateDevPort('pin-second');
        } catch (error) {
          refusal = error.message;
        }
        return {
          start: m.PORT_RANGE_START,
          end: m.PORT_RANGE_END,
          label: m.PORT_RANGE_LABEL,
          first,
          refusal,
        };
      }`),
    );

    expect(result.code).toBe(0);

    const child = childJson(result.stdout);

    expect({ start: child.start, end: child.end }).toEqual({
      start: base,
      end: base,
    });
    expect(child.first).toBe(base);
    expect(child.refusal).toContain(`окно ${base}–${base}, источник ISSUE_RESOLVER_PORT_RANGE_START`);
    expect(child.refusal).toContain('управляемый диапазон 5100–5299');
    expect(child.refusal).toContain('окно исчерпано: 1 у активных задач, 0 занято извне');
    expect(child.refusal).toContain('ISSUE_RESOLVER_PORT_RANGE_START');
    expect(child.refusal).not.toContain('занято 1 из 1');
    expect(child.label).toBe(`${base}–${base}`);
  });

  it('потомок печатает выбранное окно при загрузке модуля', async () => {
    const base = await freeRunBase(1);

    const result = await runChild(
      {
        VITEST: undefined,
        ISSUE_RESOLVER_PORT_RANGE_START: String(base),
        ISSUE_RESOLVER_PORT_RANGE_END: String(base + 1),
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        return { description: m.devPortWindowDescription() };
      }`),
    );

    expect(result.code).toBe(0);

    const printed = childStartup(result.stdout);

    expect(printed).toContain('Диапазон dev-портов:');
    expect(printed).toContain(`окно ${base}–${base + 1}`);
    expect(printed).toContain('управляемый диапазон 5100–5299');
    expect(childJson(result.stdout).description).toContain(
      'источник ISSUE_RESOLVER_PORT_RANGE_START',
    );
  });

  it('битый override: потомок жалуется в stderr и работает в окне своего pid', async () => {
    const result = await runChild(
      {
        VITEST: undefined,
        ISSUE_RESOLVER_PORT_RANGE_START: '6000',
        ISSUE_RESOLVER_PORT_RANGE_END: undefined,
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        return {
          pid: process.pid,
          start: m.PORT_RANGE_START,
          end: m.PORT_RANGE_END,
          description: m.devPortWindowDescription(),
        };
      }`),
    );

    expect(result.code).toBe(0);

    const child = childJson(result.stdout);

    expect(result.stderr).toContain(
      'Переопределение диапазона dev-портов проигнорировано',
    );
    expect(result.stderr).toContain('"6000"');
    expect(result.stderr).toContain('<пусто>');
    expect({ start: child.start, end: child.end }).toEqual(
      windowOf(child.pid),
    );
    expect(child.description).toContain(
      `слот pid % ${SLOT_COUNT} = ${Math.abs(child.pid) % SLOT_COUNT}`,
    );
    expect(child.description).toContain('источник pid');
  });

  it('исчерпание из-за внешнего сквоттера различает задачи и чужие порты', async () => {
    const base = await freeRunBase(1);

    expect(await squatter(base)).not.toBeNull();

    const result = await runChild(
      {
        ISSUE_RESOLVER_PORT_RANGE_START: String(base),
        ISSUE_RESOLVER_PORT_RANGE_END: String(base),
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        try {
          await m.allocateDevPort('squat-only');
        } catch (error) {
          return { refusal: error.message };
        }
        return { refusal: null };
      }`),
    );

    expect(result.code).toBe(0);

    const refusal = childJson(result.stdout).refusal;

    expect(refusal).toContain(`окно ${base}–${base}`);
    expect(refusal).toContain('окно исчерпано: 0 у активных задач, 1 занято извне');
  });

  it('startup-строка не печатается внутри vitest-воркера', async () => {
    const base = await freeRunBase(1);

    const result = await runChild(
      {
        VITEST: 'true',
        ISSUE_RESOLVER_PORT_RANGE_START: String(base),
        ISSUE_RESOLVER_PORT_RANGE_END: String(base),
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        return { start: m.PORT_RANGE_START };
      }`),
    );

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('Диапазон dev-портов:');
    expect(childJson(result.stdout).start).toBe(base);
  });

  it('потомок с трёхпортовым окном выдаёт подряд с шагом 1', async () => {
    const base = await freeRunBase(3);

    const result = await runChild(
      {
        ISSUE_RESOLVER_PORT_RANGE_START: String(base),
        ISSUE_RESOLVER_PORT_RANGE_END: String(base + 2),
      },
      childProbe(`async () => {
        const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
        const a = await m.allocateDevPort('run-a');
        const b = await m.allocateDevPort('run-b');
        const c = await m.allocateDevPort('run-c');
        m.releaseIssueDevPorts('run-a');
        const d = await m.allocateDevPort('run-d');
        return { a, b, c, d };
      }`),
    );

    expect(result.code).toBe(0);

    const child = childJson(result.stdout);

    expect(child).toEqual({
      a: base,
      b: base + 1,
      c: base + 2,
      d: base,
    });
  });

  it('потомки с разными pid получают окна своих pid', async () => {
    const script = childProbe(`async () => {
      const m = await import(${JSON.stringify(ALLOCATOR_MODULE)});
      return { pid: process.pid, start: m.PORT_RANGE_START, end: m.PORT_RANGE_END };
    }`);
    const env = {
      ISSUE_RESOLVER_PORT_RANGE_START: undefined,
      ISSUE_RESOLVER_PORT_RANGE_END: undefined,
    };
    const results = await Promise.all([
      runChild(env, script),
      runChild(env, script),
    ]);

    const windows = results.map((result) => {
      expect(result.code).toBe(0);
      return childJson(result.stdout);
    });

    for (const child of windows) {
      expect({ start: child.start, end: child.end }).toEqual(
        windowOf(child.pid),
      );
    }

    const [left, right] = windows;

    if (left.start === right.start) {
      expect(Math.abs(left.pid) % SLOT_COUNT).toBe(
        Math.abs(right.pid) % SLOT_COUNT,
      );
    } else {
      expect(left.end < right.start || right.end < left.start).toBe(true);
    }
  });
});
