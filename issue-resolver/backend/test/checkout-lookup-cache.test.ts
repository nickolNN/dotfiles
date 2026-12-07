import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CheckoutState,
  createCheckoutLookup,
  findCheckoutFor,
} from '../src/git/checkout';

const CLIENTS = 'https://github.com/bitwarden/clients.git';
const BUILD = { repository_url: CLIENTS };

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-lookup-'));
  roots.push(root);
  return root;
}

function checkoutOf(repoDir: string, url: string): void {
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  writeFileSync(
    join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = ${url}\n`,
  );
}

describe('createCheckoutLookup — обход один на рабочую папку', () => {
  it('вложенный клон найден один раз и помнится для следующих строк', () => {
    const root = tempRoot();
    const nested = join(root, 'reference', 'bw-clients');
    checkoutOf(nested, CLIENTS);
    const lookup = createCheckoutLookup(root);

    const first = lookup.findCheckoutFor(BUILD);
    writeFileSync(join(nested, '.git', 'shallow'), '534caad\n');

    expect(first.dir).toBe(nested);
    expect(lookup.findCheckoutFor(BUILD).dir).toBe(nested);
  });

  it('каноническая папка проверяется каждый раз, а не из кэша', () => {
    const root = tempRoot();
    const lookup = createCheckoutLookup(root);
    const canonical = join(root, 'clients');

    expect(lookup.findCheckoutFor(BUILD)).toEqual({
      state: CheckoutState.absent,
      dir: null,
    });

    checkoutOf(canonical, CLIENTS);

    expect(lookup.findCheckoutFor(BUILD)).toEqual({
      state: CheckoutState.ready,
      dir: canonical,
    });
  });

  it('отдельный вызов видит состояние диска заново', () => {
    const root = tempRoot();
    const nested = join(root, 'reference', 'bw-clients');
    checkoutOf(nested, CLIENTS);

    expect(findCheckoutFor(root, BUILD).dir).toBe(nested);

    rmSync(join(nested, '.git', 'config'), { force: true });

    expect(findCheckoutFor(root, BUILD)).toEqual({
      state: CheckoutState.absent,
      dir: null,
    });
  });

  it('несколько строк одной задачи делят один обход', () => {
    const root = tempRoot();
    const lookup = createCheckoutLookup(root);
    const other = 'https://github.com/bitwarden/desk.git';
    checkoutOf(join(root, 'reference', 'bw-desk'), other);

    expect(lookup.findCheckoutFor(BUILD).state).toBe(CheckoutState.absent);
    expect(
      lookup.findCheckoutFor({ repository_url: other }).dir,
    ).toBe(join(root, 'reference', 'bw-desk'));
    expect(lookup.findCheckoutFor(BUILD).state).toBe(CheckoutState.absent);
  });
});
