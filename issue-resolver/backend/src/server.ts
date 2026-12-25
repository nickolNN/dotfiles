import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb, dbPathFromEnv } from './db/client';
import { reconcileInterruptedRuns } from './db/reconcile';
import { buildDepsFromEnv } from './deps';
import { startMemoryLog } from './observability/memory-log';
import { writeChildRoster } from './pi/child-agents';
import { readStepModelDefaults } from './workflow/step-model-defaults';
import {
  resumeOrphanedIterations,
  resumePendingIterations,
} from './workflow/iteration-queue';
import { resumeOrphanedManagerRuns } from './workflow/manager-recovery';
import { DEFAULT_WORKSPACE_ROOT } from './workspace/paths';

const config = loadConfig();
for (const [key, val] of Object.entries(config)) {
  if (val && !process.env[key]) process.env[key] = val;
}

const memoryLog = startMemoryLog();
process.once('exit', () => memoryLog.stop());

const DEFAULT_PORT = 8080;
const HOST = '127.0.0.1';

const port = Number(process.env.PORT) || DEFAULT_PORT;

const db = createDb(dbPathFromEnv(process.env));
reconcileInterruptedRuns(db, { leaveOrphanedIterations: true });

const deps = buildDepsFromEnv(process.env);
const modelDefaults = readStepModelDefaults(db);
const modelCatalog = deps.modelSource
  ? await deps.modelSource.list().catch(() => [])
  : [];
await writeChildRoster(
  deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
  modelDefaults.childModels,
  modelDefaults.childThinkingLevels,
  modelCatalog,
);

const app = buildApp(db, deps);

try {
  await app.listen({ host: HOST, port });
} catch (error) {
  console.error(error);
  process.exit(1);
}

void resumePendingIterations(db, app.iterationRunDeps).catch((error) =>
  console.error('[queue] resumePendingIterations failed', error),
);
void resumeOrphanedIterations(db, app.iterationRunDeps).catch((error) =>
  console.error('[queue] resumeOrphanedIterations failed', error),
);
void resumeOrphanedManagerRuns(db, app.iterationRunDeps).catch((error) =>
  console.error('[queue] resumeOrphanedManagerRuns failed', error),
);