import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DB_PATH, dbPathFromEnv } from '../src/db/client';
import { buildDepsFromEnv } from '../src/deps';
import {
  DEFAULT_ORIGINALS_ROOT,
  GitCliService,
  originalsRootFromEnv,
} from '../src/git/service';

const originalsRootOf = (git: unknown): string =>
  (git as { originalsRoot: string }).originalsRoot;

describe('dbPathFromEnv', () => {
  it('BURAN_DATA_DIR задан → <DATA_DIR>/buran.db', () => {
    expect(dbPathFromEnv({ BURAN_DATA_DIR: '/data/ir' })).toBe(
      join('/data/ir', 'buran.db'),
    );
  });

  it('DATA_DIR не задан → DEFAULT_DB_PATH (текущее поведение)', () => {
    expect(dbPathFromEnv({})).toBe(DEFAULT_DB_PATH);
  });
});

describe('originalsRootFromEnv', () => {
  it('BURAN_DATA_DIR задан → <DATA_DIR>/originals', () => {
    expect(originalsRootFromEnv({ BURAN_DATA_DIR: '/data/ir' })).toBe(
      join('/data/ir', 'originals'),
    );
  });

  it('DATA_DIR не задан → /tmp/buran/originals', () => {
    expect(originalsRootFromEnv({})).toBe(DEFAULT_ORIGINALS_ROOT);
    expect(originalsRootFromEnv({})).toBe('/tmp/buran/originals');
  });
});

describe('buildDepsFromEnv — BURAN_DATA_DIR', () => {
  it('local: DATA_DIR выводит workspaces и originals', () => {
    const deps = buildDepsFromEnv({
      BURAN_LOCAL: '1',
      BURAN_DATA_DIR: '/data/ir',
    });

    expect(deps.workspaceRoot).toBe(join('/data/ir', 'workspaces'));
    expect(originalsRootOf(deps.git)).toBe(join('/data/ir', 'originals'));
  });

  it('local: DATA_DIR не задан → прежние дефолты', () => {
    const deps = buildDepsFromEnv({ BURAN_LOCAL: '1' });

    expect(deps.workspaceRoot).toBe(
      '/home/agent/workspace/.buran/workspaces',
    );
    expect(originalsRootOf(deps.git)).toBe('/tmp/buran/originals');
  });

  it('local: WORKSPACE_ROOT приоритетнее DATA_DIR', () => {
    const deps = buildDepsFromEnv({
      BURAN_LOCAL: '1',
      BURAN_DATA_DIR: '/data/ir',
      BURAN_WORKSPACE_ROOT: '/tmp/ws',
    });

    expect(deps.workspaceRoot).toBe('/tmp/ws');
    expect(originalsRootOf(deps.git)).toBe(join('/data/ir', 'originals'));
  });

  it('docker: DATA_DIR выводит workspaces и originals', () => {
    const deps = buildDepsFromEnv({
      BURAN_USE_REAL: '1',
      BURAN_DATA_DIR: '/data/ir',
    });

    expect(deps.git).toBeInstanceOf(GitCliService);
    expect(deps.workspaceRoot).toBe(join('/data/ir', 'workspaces'));
    expect(originalsRootOf(deps.git)).toBe(join('/data/ir', 'originals'));
  });

  it('docker: DATA_DIR не задан → прежние дефолты', () => {
    const deps = buildDepsFromEnv({ BURAN_USE_REAL: '1' });

    expect(deps.workspaceRoot).toBe('/workspaces');
    expect(originalsRootOf(deps.git)).toBe('/tmp/buran/originals');
  });
});