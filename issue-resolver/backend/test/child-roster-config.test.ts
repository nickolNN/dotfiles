import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '@issue-resolver/shared';
import { childAgentId, childRosterDirFor, writeChildRoster } from '../src/pi/child-agents';

const CATALOG: ModelDescriptor[] = [
  { id: 'qwen3.8-flash', provider: 'provider1', input: ['text', 'image'] },
];

async function withRoster(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'roster-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function readChild(dir: string, name: string): Promise<string> {
  return readFile(
    join(childRosterDirFor(dir), `${childAgentId(name)}.md`),
    'utf-8',
  );
}

describe('writeChildRoster model configuration', () => {
  it('emits model and thinking frontmatter when configured and in catalog', async () => {
    await withRoster(async (dir) => {
      await writeChildRoster(
        dir,
        { viewer: 'provider1/qwen3.8-flash' },
        { viewer: 'low' },
        CATALOG,
      );
      const body = await readChild(dir, 'viewer');
      expect(body).toContain('model: "provider1/qwen3.8-flash"');
      expect(body).toContain('thinking: "low"');
    });
  });

  it('omits model when the configured model is absent from the catalog (inherit)', async () => {
    await withRoster(async (dir) => {
      await writeChildRoster(
        dir,
        { viewer: 'provider1/absent' },
        { viewer: 'low' },
        CATALOG,
      );
      const body = await readChild(dir, 'viewer');
      expect(body).not.toContain('model:');
      expect(body).not.toContain('thinking:');
    });
  });

  it('emits no model line when unconfigured (default inherit)', async () => {
    await withRoster(async (dir) => {
      await writeChildRoster(dir, {}, {}, CATALOG);
      const body = await readChild(dir, 'viewer');
      expect(body).not.toContain('model:');
    });
  });

  it('omits thinking when a model is set but no thinking level is configured', async () => {
    await withRoster(async (dir) => {
      await writeChildRoster(
        dir,
        { recon: 'provider1/qwen3.8-flash' },
        {},
        CATALOG,
      );
      const body = await readChild(dir, 'recon');
      expect(body).toContain('model: "provider1/qwen3.8-flash"');
      expect(body).not.toContain('thinking:');
    });
  });
});