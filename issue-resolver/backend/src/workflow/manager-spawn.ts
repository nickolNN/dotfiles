import { eq } from 'drizzle-orm';
import { issues } from '../db/schema';
import { managerModelFor, managerThinkingLevelFor } from './manager-settings';
import { runManagerAgent } from './manager-run';
import { refreshLatestResultSnapshot } from './result-snapshot';
import {
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../workspace/paths';
import type { Db } from '../db/client';
import type { IterationRunDeps } from './service-contracts';
import type { IterationTerminalOutcome } from './iteration/contracts';

export async function spawnManagerAgent(
  db: Db,
  deps: IterationRunDeps,
  outcome: IterationTerminalOutcome,
): Promise<void> {
  const wsRoot = deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const hostDir = workspaceHostDirFor(wsRoot, outcome.issueId);
  const issue = db
    .select({ description: issues.description })
    .from(issues)
    .where(eq(issues.id, outcome.issueId))
    .get();

  await runManagerAgent({ ...deps, db }, {
    issueId: outcome.issueId,
    containerName: outcome.containerName,
    hostDir,
    issueTitle: outcome.issueTitle,
    description: issue?.description ?? '',
    repoPaths: outcome.repoPaths,
    iterationId: outcome.iterationId,
    iterationNumber: outcome.iterationNumber,
    iterationStatus: outcome.iterationStatus,
    model: managerModelFor(db, outcome.issueId, outcome.iterationId),
    thinkingLevel:
      managerThinkingLevelFor(db, outcome.issueId, outcome.iterationId) ?? outcome.thinkingLevel,
    trigger: 'post-iteration',
  });
  try {
    await refreshLatestResultSnapshot(db, deps.workspaceRoot, outcome.issueId);
  } catch (error) {
    console.error('refresh report snapshot failed', error);
  }
}