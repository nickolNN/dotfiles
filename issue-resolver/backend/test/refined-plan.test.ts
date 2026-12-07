import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readExpandedPlan } from '../src/workflow/engine';

const section = (title: string, body: string): string =>
  `${title}\n\n${body}\n\n`;

describe('readExpandedPlan', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plan-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('отдаёт plan.md целиком — исполнитель получает развёрнутый бриф', async () => {
    writeFileSync(join(dir, 'plan.md'), '# Plan\n\nРешение D1: ...\n');
    await expect(readExpandedPlan(dir)).resolves.toEqual({
      text: '# Plan\n\nРешение D1: ...',
      truncated: false,
      omitted: [],
    });
  });

  it('нет plan.md → null, шаг не падает и остаётся summary', async () => {
    await expect(readExpandedPlan(dir)).resolves.toBeNull();
  });

  it('пустой plan.md → null, а не пустая строка в промпте', async () => {
    writeFileSync(join(dir, 'plan.md'), '   \n\n\t');
    await expect(readExpandedPlan(dir)).resolves.toBeNull();
  });

  it('длинный plan.md без разделов режется по символам и зовёт в файл', async () => {
    writeFileSync(join(dir, 'plan.md'), 'x'.repeat(20_000));
    const plan = await readExpandedPlan(dir);

    expect(plan?.truncated).toBe(true);
    expect(plan?.omitted).toEqual([]);
    expect(plan?.text.startsWith('x'.repeat(12_000))).toBe(true);
    expect(plan?.text).toContain('the rest of the document');
    expect(plan?.text).toContain('plan.md at the working-folder root holds the full brief');
  });

  it('ровно на границе — ещё не обрезан', async () => {
    writeFileSync(join(dir, 'plan.md'), 'x'.repeat(12_000));
    const plan = await readExpandedPlan(dir);

    expect(plan?.truncated).toBe(false);
    expect(plan?.text.length).toBe(12_000);
  });

  it('режет по границе раздела: приёмка остаётся в промпте, хвост — в списке', async () => {
    writeFileSync(
      join(dir, 'plan.md'),
      section('# План', 'a'.repeat(6_000)) +
        section('## Критерии приёмки', 'b'.repeat(2_000)) +
        section('## Риски', 'c'.repeat(6_000)),
    );
    const plan = await readExpandedPlan(dir);

    expect(plan?.truncated).toBe(true);
    expect(plan?.omitted).toEqual(['Риски']);
    expect(plan?.text).toContain('Критерии приёмки');
    expect(plan?.text).not.toContain('## Риски');
    expect(plan?.text).toContain('«Риски»');
    expect((plan?.text.length ?? 0)).toBeLessThan(12_000);
  });

  it('раздел до половины бюджета — рез по символам, а не куцая шапка', async () => {
    writeFileSync(
      join(dir, 'plan.md'),
      section('# Заголовок', 'a'.repeat(2_000)) +
        section('## Поздно', 'b'.repeat(20_000)),
    );
    const plan = await readExpandedPlan(dir);

    expect(plan?.truncated).toBe(true);
    expect(plan?.omitted).toEqual([]);
    expect(plan?.text.startsWith('x'.repeat(1))).toBe(false);
    expect(plan?.text).toContain('## Поздно');
    expect(plan?.text).toContain('the rest of the document');
  });

  it('много разделов за резом: в промпте первые восемь, полный список — в omitted', async () => {
    writeFileSync(
      join(dir, 'plan.md'),
      section('# План', 'a'.repeat(7_000)) +
        Array.from({ length: 14 }, (_, i) =>
          section(`## Раздел ${i + 1}`, 'b'.repeat(1_000)),
        ).join(''),
    );
    const plan = await readExpandedPlan(dir);

    expect(plan?.truncated).toBe(true);
    expect((plan?.omitted.length ?? 0)).toBeGreaterThan(8);
    expect(plan?.text).not.toContain('Раздел 14\n');
    expect(plan?.text).toMatch(/and \d+ more/);
  });

  it('plan.md — каталог → null, чужой файл мимо', async () => {
    mkdirSync(join(dir, 'plan.md'), { recursive: true });
    await expect(readExpandedPlan(dir)).resolves.toBeNull();
  });
});
