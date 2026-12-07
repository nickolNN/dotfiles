import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE,
  MULTIPLE_DEV_SERVERS_MESSAGE,
  devServerBootstrapConflict,
  devServerEntryConflict,
  isDevServerEntry,
} from '../src/validation';

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

const OWNED_MESSAGES = [
  MULTIPLE_DEV_SERVERS_MESSAGE,
  DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE,
];

const OWNERS = [
  {
    name: 'devServerEntryConflict',
    sites: [
      'validation.ts',
      'routes/issues/repositories.ts',
      'routes/issues/issue-crud.ts',
    ],
  },
  {
    name: 'devServerBootstrapConflict',
    sites: ['validation.ts', 'routes/issues/repositories.ts'],
  },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return path.endsWith('.ts') ? [path] : [];
  });
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function readSource(file: string): string {
  return readFileSync(join(SRC_DIR, file), 'utf8');
}

describe('правило одной точки входа dev-сервера', () => {
  it('ни одной или ровно одна отметка — конфликта нет', () => {
    expect(devServerEntryConflict([])).toBeNull();
    expect(devServerEntryConflict([{ dev_server: false }, {}])).toBeNull();
    expect(
      devServerEntryConflict([{ dev_server: true }, { dev_server: false }]),
    ).toBeNull();
  });

  it('две отметки — текст владельца правила', () => {
    expect(
      devServerEntryConflict([{ dev_server: true }, { dev_server: true }]),
    ).toBe(MULTIPLE_DEV_SERVERS_MESSAGE);
  });

  it('отметкой считается только dev_server: true', () => {
    expect(isDevServerEntry({})).toBe(false);
    expect(isDevServerEntry({ dev_server: undefined })).toBe(false);
    expect(isDevServerEntry({ dev_server: true })).toBe(true);
  });

  it('гейт bootstrap: точка входа без bootstrap — текст владельца', () => {
    expect(
      devServerBootstrapConflict({
        dev_server: true,
        bootstrap_enabled: false,
      }),
    ).toBe(DEV_SERVER_NEEDS_BOOTSTRAP_MESSAGE);
    expect(
      devServerBootstrapConflict({
        dev_server: true,
        bootstrap_enabled: true,
      }),
    ).toBeNull();
    expect(
      devServerBootstrapConflict({
        dev_server: undefined,
        bootstrap_enabled: false,
      }),
    ).toBeNull();
  });

  it('текст каждого правила живёт один раз во всём src', () => {
    const texts = sourceFiles(SRC_DIR).map((path) =>
      readFileSync(path, 'utf8'),
    );
    const counts = OWNED_MESSAGES.map(
      (message) =>
        texts.reduce((sum, text) => sum + occurrences(text, message), 0),
    );
    expect(counts).toEqual([1, 1]);
  });

  it('каждый сайт спрашивает владельца, а не переписывает правило', () => {
    const missing = OWNERS.flatMap(({ name, sites }) =>
      sites
        .filter((file) => occurrences(readSource(file), `= ${name}(`) === 0)
        .map((file) => `${file} -> ${name}`),
    );
    expect(missing).toEqual([]);
  });

  it('legacy PUT больше не пишет 409 сам', () => {
    expect(
      occurrences(readSource('routes/issues/issue-crud.ts'), 'status(409)'),
    ).toBe(0);
    expect(
      occurrences(readSource('routes/issues/issue-crud.ts'), 'conflictWithCode('),
    ).toBe(1);
  });

  it('coded-409 маршрутов issues отправляет один writer', () => {
    const writers = sourceFiles(join(SRC_DIR, 'routes', 'issues'))
      .filter(
        (path) =>
          occurrences(readFileSync(path, 'utf8'), 'status(409).send(') > 0,
      )
      .map((path) => relative(SRC_DIR, path));
    expect(writers).toEqual(['routes/issues/repositories.ts']);
  });
});
