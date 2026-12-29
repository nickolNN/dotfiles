import type Database from 'better-sqlite3';

function renameReportKeyToManager(
  value: unknown,
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!('report' in record)) return null;
  if (!('manager' in record)) record.manager = record.report;
  delete record.report;
  return record;
}

const STEP_KEY_RENAMES: readonly { select: string; update: string }[] = [
  {
    select:
      'SELECT id, step_models AS value FROM issues WHERE step_models LIKE \'%"report"%\'',
    update: 'UPDATE issues SET step_models = ? WHERE id = ?',
  },
  {
    select:
      'SELECT id, step_thinking_levels AS value FROM issues WHERE step_thinking_levels LIKE \'%"report"%\'',
    update: 'UPDATE issues SET step_thinking_levels = ? WHERE id = ?',
  },
  {
    select:
      'SELECT id, step_models AS value FROM iterations WHERE step_models LIKE \'%"report"%\'',
    update: 'UPDATE iterations SET step_models = ? WHERE id = ?',
  },
  {
    select:
      'SELECT id, step_thinking_levels AS value FROM iterations WHERE step_thinking_levels LIKE \'%"report"%\'',
    update: 'UPDATE iterations SET step_thinking_levels = ? WHERE id = ?',
  },
];

function migrateStoredDefaultStepModels(sqlite: Database.Database): void {
  const defaults = sqlite
    .prepare("SELECT value FROM settings WHERE key = 'default_step_models'")
    .get() as { value: string } | undefined;
  if (!defaults) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(defaults.value) as Record<string, unknown>;
  } catch {
    return;
  }
  const migrated = renameReportKeyToManager(parsed) ?? parsed;
  for (const key of ['stepModels', 'stepThinkingLevels']) {
    const nested = renameReportKeyToManager(migrated[key]);
    if (nested !== null) migrated[key] = nested;
  }
  if (JSON.stringify(migrated) !== defaults.value) {
    sqlite
      .prepare("UPDATE settings SET value = ? WHERE key = 'default_step_models'")
      .run(JSON.stringify(migrated));
  }
}

export function migrateReportStepToManager(sqlite: Database.Database): void {
  sqlite.exec("UPDATE step_runs SET step = 'manager' WHERE step = 'report'");
  for (const { select, update } of STEP_KEY_RENAMES) {
    const rows = sqlite.prepare(select).all() as {
      id: string;
      value: string;
    }[];
    const write = sqlite.prepare(update);
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      const migrated = renameReportKeyToManager(parsed);
      if (migrated !== null) {
        write.run(JSON.stringify(migrated), row.id);
      }
    }
  }
  migrateStoredDefaultStepModels(sqlite);
}
