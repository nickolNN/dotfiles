import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Iteration } from '@issue-resolver/shared';
import { describe, expect, it, vi } from 'vitest';
import { FakeMrClient } from '../src/pr/mr';
import type {
  RunIterationInput,
  WorkflowDeps,
} from '../src/workflow/iteration/contracts';
import { publishPrResult } from '../src/workflow/pr-publish';

const URL = 'https://b.yadro.com/scm/kos/app.git';
const TASK_BRANCH = 'feature/changes-182dd3';
const MR_URL = 'https://b.yadro.com/projects/KOS/repos/app/pull-requests/629';

async function harness(mr: FakeMrClient): Promise<{
  root: string;
  deps: WorkflowDeps;
  commitAndPush: ReturnType<typeof vi.fn>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'pr-target-'));
  const commitAndPush = vi.fn(async () => ({ branchName: 'unused' }));
  const deps = {
    workspaceRoot: root,
    mr,
    git: { commitAndPush },
    sse: { publish: vi.fn() },
  } as unknown as WorkflowDeps;
  return { root, deps, commitAndPush };
}

function inputFor(
  repositories: RunIterationInput['repositories'],
): RunIterationInput {
  return {
    issue: {
      id: '54a35168-fa09-480c-b84a-fd2b14282a3a',
      title: 'Drive to Angular 22',
      pipelineSteps: [],
    },
    iteration: { id: 'iter-1', number: 2 } as Iteration,
    repositories,
    mrToken: 'token',
  } as RunIterationInput;
}

const repoRow = (defaultBranch: string | null) => ({
  id: 'r1',
  repository_url: URL,
  base_branch: TASK_BRANCH,
  default_branch: defaultBranch,
  create_mr: true,
});

async function publish(
  deps: WorkflowDeps,
  root: string,
  repositories: RunIterationInput['repositories'],
  branch: string,
) {
  return publishPrResult(
    deps,
    inputFor(repositories),
    [{ repoUrl: URL, path: join(root, 'issue-1', 'app'), branch }],
    'Drive to Angular 22',
    'description',
    'step-run-1',
  );
}

describe('publishPrResult — ветка задачи и целевая ветка MR', () => {
  it('открытый MR по head задаёт базу: пуш в ветку задачи, обновление её MR', async () => {
    const mr = new FakeMrClient();
    mr.openMrs = [
      {
        repositoryUrl: URL,
        headBranch: TASK_BRANCH,
        baseBranch: 'dev',
        mrUrl: MR_URL,
      },
    ];
    const find = vi.spyOn(mr, 'findOpenMr');
    const { root, deps, commitAndPush } = await harness(mr);

    const outcome = await publish(deps, root, [repoRow('dev')], TASK_BRANCH);

    expect(outcome.errors).toEqual([]);
    expect(find.mock.calls[0][0].baseBranch).toBeUndefined();
    expect(commitAndPush).toHaveBeenCalledWith(
      expect.objectContaining({
        branchName: TASK_BRANCH,
        squashBase: 'origin/dev',
      }),
    );
    expect(mr.calls).toHaveLength(0);
    expect(mr.updateCalls).toHaveLength(1);
    expect(mr.updateCalls[0].mrId).toBe(MR_URL);
  });

  it('MR перетаргетен — его база важнее default_branch репозитория', async () => {
    const mr = new FakeMrClient();
    mr.openMrs = [
      {
        repositoryUrl: URL,
        headBranch: TASK_BRANCH,
        baseBranch: 'release/22',
        mrUrl: MR_URL,
      },
    ];
    const { root, deps, commitAndPush } = await harness(mr);

    await publish(deps, root, [repoRow('dev')], TASK_BRANCH);

    expect(commitAndPush).toHaveBeenCalledWith(
      expect.objectContaining({ squashBase: 'origin/release/22' }),
    );
    expect(mr.updateCalls).toHaveLength(1);
    expect(mr.calls).toHaveLength(0);
  });

  it('без открытого MR база — default_branch, MR открывается head = ветка задачи', async () => {
    const mr = new FakeMrClient();
    const { root, deps, commitAndPush } = await harness(mr);

    const outcome = await publish(deps, root, [repoRow('dev')], TASK_BRANCH);

    expect(outcome.errors).toEqual([]);
    expect(commitAndPush).toHaveBeenCalledWith(
      expect.objectContaining({
        branchName: TASK_BRANCH,
        squashBase: 'origin/dev',
      }),
    );
    expect(mr.calls).toHaveLength(1);
    expect(mr.calls[0].baseBranch).toBe('dev');
    expect(mr.calls[0].headBranch).toBe(TASK_BRANCH);
  });

  it('ветка задачи совпадает с целевой — публикуется сгенерированная feature-ветка', async () => {
    const mr = new FakeMrClient();
    const { root, deps, commitAndPush } = await harness(mr);

    await publish(deps, root, [repoRow('dev')], 'dev');

    const branch = commitAndPush.mock.calls[0][0].branchName as string;
    expect(branch).toMatch(/^feature\//);
    expect(branch).not.toBe('dev');
    expect(commitAndPush).toHaveBeenCalledWith(
      expect.objectContaining({ squashBase: 'origin/dev' }),
    );
    expect(mr.calls[0].headBranch).toBe(branch);
    expect(mr.calls[0].baseBranch).toBe('dev');
  });

  it('без default_branch и без MR база — ветка задачи (прежнее поведение)', async () => {
    const mr = new FakeMrClient();
    const { root, deps, commitAndPush } = await harness(mr);

    await publish(deps, root, [repoRow(null)], TASK_BRANCH);

    expect(commitAndPush).toHaveBeenCalledWith(
      expect.objectContaining({ squashBase: `origin/${TASK_BRANCH}` }),
    );
    expect(commitAndPush.mock.calls[0][0].branchName).toMatch(/^feature\//);
  });
});
