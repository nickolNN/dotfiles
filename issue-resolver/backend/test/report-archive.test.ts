import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { archiveReportSession } from '../src/workflow/report-archive';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

const ISSUE_ID = 'abc12345-0000-0000-0000-000000000000';
const SESSION_ID = `issue.${ISSUE_ID}.manager`;
const GOOD = `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.mocked(readdirSync).mockReset();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-report-archive-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function withSessionDir(root: string): string {
  const previous = process.env.PI_SESSION_DIR;
  process.env.PI_SESSION_DIR = root;
  cleanups.push(() => {
    if (previous === undefined) delete process.env.PI_SESSION_DIR;
    else process.env.PI_SESSION_DIR = previous;
  });
  const dir = join(root, `issue-${ISSUE_ID}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, GOOD), '{"type":"session"}');
  return dir;
}

describe('archiveReportSession — враждебные имена не читают и не удаляют внешние файлы', () => {
  it('имя с ../ не копируется в архив и не удаляется', () => {
    const root = tempRoot();
    withSessionDir(root);
    const victim = join(root, `${SESSION_ID}.jsonl`);
    writeFileSync(victim, 'victim');
    vi.mocked(readdirSync).mockReturnValueOnce([
      `../${SESSION_ID}.jsonl`,
      GOOD,
    ] as never);

    const target = join(root, 'archive');
    const moved = archiveReportSession(ISSUE_ID, SESSION_ID, target);

    expect(moved).toEqual([GOOD]);
    expect(existsSync(join(target, GOOD))).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('victim');
    expect(existsSync(join(target, `${SESSION_ID}.jsonl`))).toBe(false);
  });

  it('абсолютное имя отклоняется, файл за пределами сессии остаётся', () => {
    const root = tempRoot();
    withSessionDir(root);
    const victim = join(root, `outside-${SESSION_ID}.jsonl`);
    writeFileSync(victim, 'victim');
    vi.mocked(readdirSync).mockReturnValueOnce([victim, GOOD] as never);

    const target = join(root, 'archive');
    const moved = archiveReportSession(ISSUE_ID, SESSION_ID, target);

    expect(moved).toEqual([GOOD]);
    expect(existsSync(join(target, GOOD))).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('victim');
    expect(
      existsSync(join(target, `outside-${SESSION_ID}.jsonl`)),
    ).toBe(false);
  });
});