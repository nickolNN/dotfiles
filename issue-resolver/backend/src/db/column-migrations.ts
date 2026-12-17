export interface ColumnMigration {
  column: string;
  add: string;
  rename?: { from: string; sql: string };
}

export const ITERATION_COLUMNS: readonly ColumnMigration[] = [
  {
    column: 'review_context',
    add: "ALTER TABLE iterations ADD COLUMN review_context TEXT NOT NULL DEFAULT ''",
  },
  {
    column: 'is_review_need',
    add: 'ALTER TABLE iterations ADD COLUMN is_review_need INTEGER NOT NULL DEFAULT 0',
  },
  {
    column: 'step_models',
    add: 'ALTER TABLE iterations ADD COLUMN step_models TEXT',
  },
  {
    column: 'thinking_level',
    add: 'ALTER TABLE iterations ADD COLUMN thinking_level TEXT',
  },
  {
    column: 'step_thinking_levels',
    add: 'ALTER TABLE iterations ADD COLUMN step_thinking_levels TEXT',
  },
  {
    column: 'worker_count',
    add: 'ALTER TABLE iterations ADD COLUMN worker_count INTEGER',
  },
];

export const ISSUE_COLUMNS: readonly ColumnMigration[] = [
  { column: 'source', add: 'ALTER TABLE issues ADD COLUMN source TEXT' },
  {
    column: 'description',
    add: "ALTER TABLE issues ADD COLUMN description TEXT NOT NULL DEFAULT ''",
  },
  {
    column: 'step_models',
    add: 'ALTER TABLE issues ADD COLUMN step_models TEXT',
  },
  {
    column: 'thinking_level',
    add: 'ALTER TABLE issues ADD COLUMN thinking_level TEXT',
  },
  {
    column: 'step_thinking_levels',
    add: 'ALTER TABLE issues ADD COLUMN step_thinking_levels TEXT',
  },
  {
    column: 'desired_result',
    add: "ALTER TABLE issues ADD COLUMN desired_result TEXT NOT NULL DEFAULT 'md'",
  },
  {
    column: 'dev_server_port',
    add: 'ALTER TABLE issues ADD COLUMN dev_server_port INTEGER',
  },
  {
    column: 'dev_server_pid',
    add: 'ALTER TABLE issues ADD COLUMN dev_server_pid INTEGER',
  },
  {
    column: 'tag_id',
    add: 'ALTER TABLE issues ADD COLUMN tag_id TEXT REFERENCES tags(id) ON DELETE SET NULL',
  },
  {
    column: 'devops_model',
    add: 'ALTER TABLE issues ADD COLUMN devops_model TEXT',
    rename: {
      from: 'bootstrapper_model',
      sql: 'ALTER TABLE issues RENAME COLUMN bootstrapper_model TO devops_model',
    },
  },
  {
    column: 'devops_thinking_level',
    add: 'ALTER TABLE issues ADD COLUMN devops_thinking_level TEXT',
    rename: {
      from: 'bootstrapper_thinking_level',
      sql: 'ALTER TABLE issues RENAME COLUMN bootstrapper_thinking_level TO devops_thinking_level',
    },
  },
  {
    column: 'worker_count',
    add: 'ALTER TABLE issues ADD COLUMN worker_count INTEGER',
  },
  {
    column: 'merge_requests',
    add: 'ALTER TABLE issues ADD COLUMN merge_requests TEXT',
  },
];

export const ISSUE_REPOSITORY_COLUMNS: readonly ColumnMigration[] = [
  {
    column: 'create_mr',
    add: 'ALTER TABLE issue_repositories ADD COLUMN create_mr INTEGER NOT NULL DEFAULT 0',
  },
  {
    column: 'bootstrap_enabled',
    add: 'ALTER TABLE issue_repositories ADD COLUMN bootstrap_enabled INTEGER NOT NULL DEFAULT 1',
  },
  {
    column: 'run_instructions',
    add: 'ALTER TABLE issue_repositories ADD COLUMN run_instructions TEXT',
  },
  {
    column: 'run_instructions_status',
    add: "ALTER TABLE issue_repositories ADD COLUMN run_instructions_status TEXT NOT NULL DEFAULT 'unknown'",
  },
];

export const REPOSITORY_COLUMNS: readonly ColumnMigration[] = [
  {
    column: 'url',
    add: "ALTER TABLE repositories ADD COLUMN url TEXT NOT NULL DEFAULT ''",
  },
  { column: 'platform', add: 'ALTER TABLE repositories ADD COLUMN platform TEXT' },
  { column: 'full_name', add: 'ALTER TABLE repositories ADD COLUMN full_name TEXT' },
  {
    column: 'default_branch',
    add: 'ALTER TABLE repositories ADD COLUMN default_branch TEXT',
  },
  { column: 'clone_url', add: 'ALTER TABLE repositories ADD COLUMN clone_url TEXT' },
  { column: 'language', add: 'ALTER TABLE repositories ADD COLUMN language TEXT' },
  {
    column: 'description',
    add: 'ALTER TABLE repositories ADD COLUMN description TEXT',
  },
  { column: 'is_private', add: 'ALTER TABLE repositories ADD COLUMN is_private INTEGER' },
  {
    column: 'connection_status',
    add: "ALTER TABLE repositories ADD COLUMN connection_status TEXT NOT NULL DEFAULT 'unknown'",
  },
  {
    column: 'last_validated_at',
    add: 'ALTER TABLE repositories ADD COLUMN last_validated_at TEXT',
  },
  {
    column: 'write_access',
    add: 'ALTER TABLE repositories ADD COLUMN write_access INTEGER NOT NULL DEFAULT 0',
  },
  {
    column: 'run_instructions',
    add: 'ALTER TABLE repositories ADD COLUMN run_instructions TEXT',
  },
  {
    column: 'run_instructions_status',
    add: "ALTER TABLE repositories ADD COLUMN run_instructions_status TEXT NOT NULL DEFAULT 'unknown'",
  },
  {
    column: 'test_credentials',
    add: 'ALTER TABLE repositories ADD COLUMN test_credentials TEXT',
  },
  {
    column: 'created_at',
    add: "ALTER TABLE repositories ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
  },
  {
    column: 'updated_at',
    add: "ALTER TABLE repositories ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
  },
];

export const STEP_RUN_COLUMNS: readonly ColumnMigration[] = [
  {
    column: 'events',
    add: "ALTER TABLE step_runs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
  },
];

export const STEP_OUTPUT_COLUMNS: readonly ColumnMigration[] = [
  {
    column: 'stdout',
    add: "ALTER TABLE step_outputs ADD COLUMN stdout TEXT NOT NULL DEFAULT ''",
  },
  {
    column: 'stderr',
    add: "ALTER TABLE step_outputs ADD COLUMN stderr TEXT NOT NULL DEFAULT ''",
  },
  {
    column: 'events',
    add: "ALTER TABLE step_outputs ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
  },
  { column: 'stats', add: 'ALTER TABLE step_outputs ADD COLUMN stats TEXT' },
];

export const RETRO_RUN_COLUMNS: readonly ColumnMigration[] = [
  { column: 'model', add: 'ALTER TABLE retro_runs ADD COLUMN model TEXT' },
  { column: 'instructions', add: 'ALTER TABLE retro_runs ADD COLUMN instructions TEXT' },
  {
    column: 'session_limit',
    add: 'ALTER TABLE retro_runs ADD COLUMN session_limit INTEGER',
  },
  {
    column: 'thinking_level',
    add: 'ALTER TABLE retro_runs ADD COLUMN thinking_level TEXT',
  },
];
