import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Iteration } from '@issue-resolver/shared';
import { describe, expect, it, vi } from 'vitest';
import { FakeMrClient } from '../src/pr/mr';
import type { WorkflowDeps } from '../src/workflow/iteration/contracts';
import type { RunIterationInput } from '../src/workflow/iteration/contracts';
import {
  mrDescriptionFromFile,
  publishPrResult,
} from '../src/workflow/pr-publish';

const MARKDOWN = [
  '## Summary',
  '',
  'A "quoted" path: `src\\auth\\session.ts`.',
  '',
  '```ts',
  'const retry = 3;',
  '```',
  '',
  '## Merge Danger',
  '**Door:** two-way',
].join('\n');

async function workspaceWith(
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pr-desc-'));
  const dir = join(root, 'issue-1', 'iterations', '7');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text, 'utf8');
  }
  return root;
}

describe('mrDescriptionFromFile', () => {
  it('reads the per-repository file', async () => {
    const root = await workspaceWith({ 'mr-description-app.md': MARKDOWN });

    await expect(
      mrDescriptionFromFile(join(root, 'issue-1'), 7, 'app', true),
    ).resolves.toBe(MARKDOWN);
  });

  it('falls back to the shared file for a single target', async () => {
    const root = await workspaceWith({ 'mr-description.md': MARKDOWN });

    await expect(
      mrDescriptionFromFile(join(root, 'issue-1'), 7, 'app', true),
    ).resolves.toBe(MARKDOWN);
  });

  it('ignores the shared file when several repositories are published', async () => {
    const root = await workspaceWith({ 'mr-description.md': MARKDOWN });

    await expect(
      mrDescriptionFromFile(join(root, 'issue-1'), 7, 'app', false),
    ).resolves.toBeNull();
  });

  it('prefers the per-repository file over the shared one', async () => {
    const root = await workspaceWith({
      'mr-description-app.md': 'per repo',
      'mr-description.md': 'shared',
    });

    await expect(
      mrDescriptionFromFile(join(root, 'issue-1'), 7, 'app', true),
    ).resolves.toBe('per repo');
  });

  it('treats a missing or blank file as absent', async () => {
    const root = await workspaceWith({ 'mr-description.md': '  \n\t\n' });

    await expect(
      mrDescriptionFromFile(join(root, 'issue-1'), 7, 'app', true),
    ).resolves.toBeNull();
    await expect(
      mrDescriptionFromFile(join(root, 'issue-1'), 9, 'app', true),
    ).resolves.toBeNull();
  });
});

function depsFor(root: string, mr: FakeMrClient): WorkflowDeps {
  return {
    workspaceRoot: root,
    mr,
    git: {
      commitAndPush: vi.fn(async () => ({ branchName: 'feature/kos-1-x' })),
    },
    sse: { publish: vi.fn() },
  } as unknown as WorkflowDeps;
}

function inputFor(
  repositories: RunIterationInput['repositories'],
): RunIterationInput {
  return {
    issue: { id: 'issue-1', title: 'KOS-1: fix login', pipelineSteps: [] },
    iteration: { id: 'iter-1', number: 7 } as Iteration,
    repositories,
    mrToken: 'token',
  } as RunIterationInput;
}

const repo = (url: string, createMr = true) => ({
  id: url,
  repository_url: url,
  base_branch: 'main',
  create_mr: createMr,
});

const URL_A = 'https://git.example.com/scm/project/app.git';
const URL_B = 'https://git.example.com/scm/project/lib.git';

describe('publishPrResult takes the description from the file', () => {
  it('publishes the file verbatim, overriding the JSON description', async () => {
    const root = await workspaceWith({ 'mr-description.md': MARKDOWN });
    const mr = new FakeMrClient();

    const outcome = await publishPrResult(
      depsFor(root, mr),
      inputFor([repo(URL_A)]),
      [{ repoUrl: URL_A, path: join(root, 'issue-1', 'app'), branch: 'main' }],
      'KOS-1: title',
      'json fallback description',
      'step-run-1',
      [
        {
          repository_url: URL_A,
          title: 'KOS-1: per-repo title',
          description: 'json per-repo description',
        },
      ],
    );

    expect(outcome.errors).toEqual([]);
    expect(mr.calls).toHaveLength(1);
    expect(mr.calls[0].description).toBe(MARKDOWN);
    expect(mr.calls[0].title).toBe('KOS-1: per-repo title');
    expect(outcome.artifacts[0].description).toBe(MARKDOWN);
  });

  it('keeps the JSON description when no file was written', async () => {
    const root = await workspaceWith({});
    const mr = new FakeMrClient();

    await publishPrResult(
      depsFor(root, mr),
      inputFor([repo(URL_A)]),
      [{ repoUrl: URL_A, path: join(root, 'issue-1', 'app'), branch: 'main' }],
      'KOS-1: title',
      'json fallback description',
      'step-run-1',
    );

    expect(mr.calls[0].description).toBe('json fallback description');
  });

  it('gives each repository its own file and never shares one between them', async () => {
    const root = await workspaceWith({
      'mr-description-app.md': 'app body',
      'mr-description.md': 'shared body',
    });
    const mr = new FakeMrClient();

    await publishPrResult(
      depsFor(root, mr),
      inputFor([repo(URL_A), repo(URL_B)]),
      [
        { repoUrl: URL_A, path: join(root, 'issue-1', 'app'), branch: 'main' },
        { repoUrl: URL_B, path: join(root, 'issue-1', 'lib'), branch: 'main' },
      ],
      'KOS-1: title',
      'json fallback description',
      'step-run-1',
      [
        { repository_url: URL_A, title: 'app title', description: '' },
        { repository_url: URL_B, title: 'lib title', description: '' },
      ],
    );

    expect(mr.calls).toHaveLength(2);
    expect(mr.calls[0].description).toBe('app body');
    expect(mr.calls[1].description).toBe('json fallback description');
  });

  it('skips a repository not marked for an MR', async () => {
    const root = await workspaceWith({ 'mr-description.md': MARKDOWN });
    const mr = new FakeMrClient();

    await publishPrResult(
      depsFor(root, mr),
      inputFor([repo(URL_A, false)]),
      [{ repoUrl: URL_A, path: join(root, 'issue-1', 'app'), branch: 'main' }],
      'KOS-1: title',
      'json fallback description',
      'step-run-1',
    );

    expect(mr.calls).toHaveLength(0);
  });
});