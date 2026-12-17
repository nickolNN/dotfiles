import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

const GLOBAL_NODE_MODULES = [
  '/usr/local/lib/node_modules',
  '/opt/bun/install/global/node_modules',
];

function piCodingAgentDir(): string | undefined {
  return GLOBAL_NODE_MODULES.map((root) =>
    join(root, '@earendil-works', 'pi-coding-agent'),
  ).find((dir) => existsSync(join(dir, 'package.json')));
}

function piAliases(): Record<string, string> {
  const codingAgent = piCodingAgentDir();
  if (!codingAgent) return {};
  const piDeps = join(codingAgent, 'node_modules');
  return {
    '@earendil-works/pi-coding-agent': codingAgent,
    '@earendil-works/pi-tui': join(piDeps, '@earendil-works', 'pi-tui'),
    typebox: join(piDeps, 'typebox'),
  };
}

export default defineConfig({
  resolve: { alias: piAliases() },
});
