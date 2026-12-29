import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/models/classifier', () => ({
  classifierTargetFromEnv: vi.fn(),
  classifyChoice: vi.fn(),
}));

import {
  classifyChoice,
  classifierTargetFromEnv,
} from '../src/models/classifier';
import { verifyResolveChangeClass } from '../src/workflow/iteration/change-class-verify';
import type { GitService } from '../src/git/types';

const TARGET = { baseUrl: 'https://gw/v1', apiKey: 'k', modelId: 'decision-model' };
const DIGEST = [
  {
    repoPath: '/repo',
    changedFiles: ['src/a.ts'],
    diffSummary: '1 file changed',
    omittedFiles: 0,
  },
];

function makeGit(): GitService {
  return { changeDigest: vi.fn(async () => DIGEST) } as unknown as GitService;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(classifierTargetFromEnv).mockReturnValue(TARGET);
});

describe('verifyResolveChangeClass', () => {
  it('returns null when nothing was reported', async () => {
    expect(await verifyResolveChangeClass(makeGit(), ['/repo'], null)).toBeNull();
  });

  it('returns null when no classifier is configured (graceful)', async () => {
    vi.mocked(classifierTargetFromEnv).mockReturnValue(null);
    expect(
      await verifyResolveChangeClass(makeGit(), ['/repo'], 'docs'),
    ).toBeNull();
  });

  it('warns on a high-confidence mismatch', async () => {
    vi.mocked(classifyChoice).mockResolvedValue({
      choice: 'code',
      confidence: 0.95,
      probabilities: {},
    });
    const warning = await verifyResolveChangeClass(makeGit(), ['/repo'], 'docs');
    expect(warning).toContain('docs');
    expect(warning).toContain('code');
  });

  it('returns null when the classifier agrees', async () => {
    vi.mocked(classifyChoice).mockResolvedValue({
      choice: 'docs',
      confidence: 0.95,
      probabilities: {},
    });
    expect(
      await verifyResolveChangeClass(makeGit(), ['/repo'], 'docs'),
    ).toBeNull();
  });

  it('returns null below the confidence threshold', async () => {
    vi.mocked(classifyChoice).mockResolvedValue({
      choice: 'code',
      confidence: 0.5,
      probabilities: {},
    });
    expect(
      await verifyResolveChangeClass(makeGit(), ['/repo'], 'docs'),
    ).toBeNull();
  });

  it('returns null when classification fails (graceful)', async () => {
    vi.mocked(classifyChoice).mockResolvedValue(null);
    expect(
      await verifyResolveChangeClass(makeGit(), ['/repo'], 'docs'),
    ).toBeNull();
  });

  it('returns null when there is no diff state', async () => {
    const git = {
      changeDigest: vi.fn(async () => []),
    } as unknown as GitService;
    expect(await verifyResolveChangeClass(git, ['/repo'], 'docs')).toBeNull();
  });
});