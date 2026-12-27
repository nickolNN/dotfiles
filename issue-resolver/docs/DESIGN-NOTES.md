# Design notes — invariants the code cannot express

Comments are banned in this repository, so the knowledge that cannot be derived
from a function lives here: ordering rules, protocol quirks, race guards, failure
semantics. Read the section you are about to change. Add a rule here when a future
reader could break it without noticing.

One invariant per bullet, with the code that owns it. Discovery stories,
measurements and rejected alternatives are deliberately not kept — they are in the
commit messages (`git log -S'<symbol>'`). A rule whose home is a prompt or a
container/global rules file is pointed at, not restated.

---

## 1. Pipeline and step order

- Every step is optional. No step may assume a neighbour exists: a prompt handing
  work to "the `review` step" is dead advice when review is not in the pipeline.
  Name the condition or say it in `summary`.
- Canonical order `refine → resolve → review → test → pr`
  (`workflow/iteration/pipeline-order.ts`, mirrored in
  `frontend/src/views/task-detail/constants.ts` and `components/IssueForm.tsx`).
  The engine executes in this order regardless of the order the API received.
  Form order is presentation only.
- `git add -A` is excluded through `.git/info/exclude`, never committed.
  Best-effort and idempotent: a failure must not abort workspace preparation.
- `timeout` vs `fail` is decided from the error text, because the runner reports
  both through one channel (`stepOutcome`, `workflow/iteration-report.ts`).
- Report persistence is logging: it must not take the iteration down when the
  write fails.

## 2. Iterations, queue, statuses

- One agent at a time per iteration — invariant of the queue and of concurrency
  accounting. The guard lives in `startNextPendingIteration` (returns early while
  the issue has a `running`/`preparing` iteration), not in its callers.
- Queue slots: one `running`, one `pending`, one `draft` per issue. The check must
  not depend on a `running` row existing, or an idle issue accepts a second
  `pending` and execution order drifts from the numbering.
- An iteration becomes terminal only through `completed`/`failed`; anything else
  leaves `startNextPendingIteration` never firing.
- **`pending` is a claim on the next free slot, not a start.** Every path that
  frees a slot must call `startNextPendingIteration`. A status flip alone is not a
  start.
- `runIssueIteration` re-reads the row before preparing and returns a terminal row
  as is — otherwise abort during preparation resurrects a cancelled iteration.
- **A running iteration holds its launch-time title snapshot; a queued one reads it
  live.** `startIterationIssue` copies `issues.title` into the launch input
  (`workflow/start-iteration.ts:92`, `:286`), and prompts, reports, branch names and
  commit messages consume that snapshot — a rename never reaches a running iteration.
  `startNextPendingIteration` re-reads the issue row at dequeue
  (`workflow/iteration-queue.ts:80`, `:92`), so a `pending` iteration picks up the new
  name. Workspace paths are id-based (`workspace/paths.ts:8`), so nothing on disk
  moves; already written reports, branches, MR titles and jira markdown keep the old
  name and nothing is rewritten retroactively.
- Stage outcomes survive a restart only inside one iteration and one plan:
  `workflow/stage-run.ts` writes `.issue-stage-manifest.json` (iterationId +
  plan-shape signature) and deletes every `.issue-stage-*.json` when it disagrees.
  Resume decisions live in that module only.
- On a terminal status the ENGINE collects the structured report mechanically
  from the persisted `step_outputs` (`buildEngineReport`,
  `workflow/iteration-report-engine.ts`), never taking the iteration down: it
  archives the previous pair and writes `report.json`. `emitIterationReport` then
  spawns the **task manager** («менеджер задачи») to compose `report.md`, and the
  engine renders `report.html` from the pair and refreshes the result snapshot.
  The manager is a task-attached agent outside the pipeline (like devops,
  `IssueRunKind.manager`); the step label is `PipelineStep.manager`; the artifact
  names (`report.md/json/html`) are unchanged. The same manager runs on demand via
  `POST /issues/:id/report` (`spawnManagerAgent`).
- Starting an iteration has exactly one implementation:
  `workflow/start-iteration.ts`. Issue create, issue start, repeat and the queue
  all call it.
- **Per-step default models and thinking live in the DB, not in git**
  (`workflow/step-model-defaults.ts`). Stored defaults are the
  `default_step_models` row of `settings` — a `{ stepModels, stepThinkingLevels }`
  JSON written through `GET/PUT /settings/step-models`; a legacy bare
  `StepModels` JSON still reads with an empty thinking map. Model ids are full
  `provider/id` strings, matched by exact full-id equality — no bare-id or suffix
  fallback. An empty or absent stored map is exactly the pre-feature behaviour.
  `createNextIteration` merges issue-level then iteration-level `step_models`
  (explicit always wins and is never validated), then fills a stored value only
  when its full id exists in the catalog (`deps.modelSource`); an absent id is
  omitted so the runner's `step_models[step] ?? model` fallback applies unchanged.
  The catalog is chat-only: `modelsFromPiConfig` skips pi 1.11.0 `type: classifier`
  / `type: image` entries — those are codemode decision/image models, not step
  models, and the gateway rejects them on chat/completions.
  Thinking merges the same way but needs no catalog check: a stored thinking
  value is kept only when the step's model made it into the merged map. Merged
  maps are stored on the iteration row, so repeats and resumes inherit them; a
  missing or failing catalog never throws and never blocks creation, and corrupt
  stored defaults read as empty. Running iterations and their rows are never
  rewritten. The maps cover the pipeline steps plus `manager` and `devops` —
  both are defaultable like steps and pass the same
  `GET/PUT /settings/step-models` validation. The devops default is consumed in
  `iterationPrepareDeps` (`workflow/start-iteration.ts`), the single chokepoint
  shared by iteration start and resume: an explicit devops model/thinking wins,
  else the stored `devops` model applies, and the stored thinking only when a
  devops model resolved. The manager run reads
  `managerModelFor`/`managerThinkingLevelFor` (`workflow/manager-settings.ts`):
  the issue's explicit `step_models.manager`/`step_thinking_levels.manager`,
  then the iteration's merged maps, then (model only) `iteration.model`; the
  iteration is the passed id or the latest completed one. The settings form,
  the new-task and iteration-form prefills and the thinking-level picker are UI
  behaviour — `FEATURES.md` §Model choice. The iteration prefill must layer the
  issue's maps over the stored preset, mirroring the merge above: prefilling the
  stored preset alone would submit it as explicit `step_models` and silently
  override the issue's models.
- **Boot recovery owns interrupted iterations; reconcile clears only what cannot
  run.** Server boot calls `reconcileInterruptedRuns(db, { leaveOrphanedIterations: true })`,
  leaving `running`/`preparing` iterations and their `running`/`pending` step_runs
  for `resumeOrphanedIterations` (right after `resumePendingIterations`, void +
  catch). The default reconcile mode (no option) still flips interrupted runs
  to failed — that is the e2e/test-harness contract.
- At boot every such row is an orphan — except iterations
  `startNextPendingIteration` started in this process, which it records and
  recovery skips.
- Per orphan: an interrupted step_run is marked failed with feedback
  `process restarted` and the iteration resumes from that step. When every
  step_run is terminal, a last success advances through shared `nextStepDecision`
  (the `advanceFrom` path) over the canonical pipeline — an exhausted pipeline
  marks the iteration `completed`, any other last step resumes from itself, and a
  preparing iteration with no step_runs resumes from the first step.
- Attempt numbers seed from the DB (`initialAttempts`) so a retry never collides
  with `step_runs UNIQUE(iteration_id, step, attempt)`; wave resume skips
  already-passed workers. Terminal iterations are never touched, so a second boot
  with nothing orphaned does nothing.
- Standalone issue-level manager re-runs are the one thing terminal iterations
  still owe: `resumeOrphanedManagerRuns` (`workflow/manager-recovery.ts`, right
  after `resumeOrphanedIterations`) finds `manager` step_runs left
  `running`/`pending` — or already failed with reconcile's
  `interrupted by server restart` feedback — whose issue has only terminal
  iterations, marks them failed with `process restarted` and relaunches through
  the same `runManagerAgent` entrypoint as `POST /issues/:id/report`, skipping
  issues with an active manager run. Rewriting the feedback keeps a second boot
  idempotent.
- `POST /iterations/:id/resume` validates synchronously (400/409) then launches
  fire-and-forget — it must never await the run.
- A pr publish failure must fail the iteration: `recordStepCompletion`
  (`iteration/step-completion.ts`) returns the final `StepRunStatus` — `failed`
  when `publishPrResult` reports errors even if the agent succeeded — and
  `step-cycle.ts` hands that returned status to the runner — the transition
  follows it, never the pre-publish status. `POST /iterations/:id/resume` (and
  `resumeFailedIteration`) additionally accepts a `completed` iteration whose
  latest step_run of the requested `fromStep` is `failed` (`latestStepRunFailed`),
  so publish can be retried without redoing the pipeline; a completed iteration
  whose requested step succeeded still gets 409.
- Statuses are frozen objects in `shared/src/status.ts`, never bare literals.
  Three coexist and are easy to mix: `TaskStatus`, `StepRunStatus`,
  `StepReportStatus`. `StepRunOutcome` (`shared/src/step-result.ts`) is the only
  place mapping evidence to a status, and `aborted` outranks everything in it.
- The literal ban is machine-checked by `closed-set-literals`
  (`eslint.config.mjs`), which collects every frozen declaration in `shared/src`.
  Declaring a member turns untouched code in another wave red — the derived set
  expanding; the fix belongs to the owner of the comparing file. A per-package
  "eslint clean" proves nothing: run `npx eslint backend/src frontend/src shared/src`,
  plus the HEAD version of any file whose domain you extended. Every waiver in
  `CLOSED_SET_EXCEPTIONS` carries its reason.
- **A blocker is a `major`/`critical` finding; a cycle ends when none is left.**
  `blockingFindings` (`shared/src/step-result.ts`): `fail` with only
  `minor`/`low`/`info` advances like a pass, and severity never overrides a `pass`.
  The safe side is explicit — `fail` with no findings, an unreadable severity and a
  `findingsMalformed` report are all blocking. `MAX_PIPELINE_ATTEMPTS` is the last
  line, not the only exit.
- **`review` proves from `file:line`, `test` proves from a reproduction.** Neither
  fills the other's role (`prompts/step-scope.md`, appended to every step prompt).
  A defect filed by both costs two development cycles.
- **`changeClass` gates the downstream steps; resolve's class is ground truth.**
  `ChangeClass` (`shared/src/status.ts`) is `none | docs | code`. The expected
  class is refine's to declare and confirm — `prompts/step-refine.md` owns that
  interview. Resolve emits the ACTUAL class in
  `StepReport.changeClass` (`shared/src/types/step.ts`), overriding refine
  upward only: expected `none`/`docs` but code changed → `code`.
  `changeClassSkips` (`shared/src/workflow.ts`) is the single skip table —
  `none` skips review/test/pr, `docs` skips test (review checks the doc change,
  pr opens the MR), `code` and an absent class skip nothing — and the runner's
  skip loop consults it before spawning, so a skipped step never starts an
  agent. An empty diff is never a fail: review/pr report `pass` with summary
  'no change needed'. The test step is the verification gate: the repo's full
  build+test suite once (regression, including resolve's TDD tests) plus
  runtime verification of the plan's acceptance criteria and resolve's
  reported scenarios — scenarios come only from plan/task/resolve, and the
  plan's criteria are where the iteration's special coverage lands.

## 3. pi processes and sessions

- `--session-id` **resumes** an existing session (`options.sessionId ??
  stepRunId`, `pi/rpc-spawn.ts`). A step's id is `run.<stepRunId>` — unique per
  attempt, so a retry starts fresh; issue-level runs use the constant
  `issue.<issueId>.<kind>`, so devops and manager reuse one session across
  attempts, and the control/SSE address is that same string
  (`SessionAddress.forIssueRun`).
- Session addresses are dot-separated (`run.<stepRunId>.s2.w1`), never slashes
  (`shared/src/session-address.ts`).
- Sessions root: `PI_SESSION_DIR` or `<PI_CODING_AGENT_DIR>/sessions`
  (`pi/session-paths.ts`). Every spawn passes `--session-dir` =
  `issueSessionDir(issueId)` = `<root>/issue-<issueId>`. Pi also reads
  `PI_CODING_AGENT_SESSION_DIR`, which nothing here sets — if it enters the
  image, this function must follow.
- **pi's session JSONL is the single source of truth for agent history; the
  engine writes nothing.** Identity: steps `run.<stepRunId>`; issue-level runs
  `issue.<issueId>.<kind>` (devops/report/manager/manager-ask); retro the run id
  under `retroSessionsRoot()/retro`. Filenames are `<ISO>_<sessionId>.jsonl`,
  sometimes `.sN.wM`. The header line's `id` is authoritative: `findSessionFile`
  (`pi/session-file.ts`) verifies it (rejecting child files), picks the newest
  mtime, and falls back to archived copies under
  `<workspace>/<issueId>/reports/*/`.
- **LF framing, not `node:readline`.** `readSessionFile` streams with constant
  memory, splitting on `\n` only: readline also splits on U+2028/U+2029, which
  are legal inside JSON strings (pi's json.md). Malformed lines are skipped and
  counted; a trailing partial line is yielded.
- History routes stream NDJSON with `x-session-source: live|archive`:
  `GET /step-runs/:id/session` (also resolves issue-level devops/manager run
  ids), `GET /retro/:id/session`, `GET /issues/:id/manager/chat/session`; no
  file answers `404`. **Fastify 5 `reply.send` does NOT accept a bare async
  iterable** — it JSON-stringifies it to `{}`; wrap in `Readable.from`
  (`routes/session-ndjson.ts`).
- `archiveReportSession` is **COPY-ONLY** (`workflow/report-archive.ts`): pi
  files are the history now, so deleting them after archiving would destroy it.
- The legacy-blob converter `pi/session-migrate.ts` turns `step_outputs.events`
  into pi v3 JSONL for rows with NO pi file. It has no CLI: `runMigrations`
  calls it (`convertAndDropSessionEvents`) immediately before dropping the four
  `events` columns, so an upgrading DB converts first and cannot lose history.
  Applied to the live DB on 2026-12-25: 109 runs, 26162 entries, 61.9 MB written
  from 291.7 MB. Mapping invariants:
  `usage` becomes a standalone entry and assistant messages carry zero usage, so
  pi's totals do not double count; transient deltas (stats, status,
  tool_update, text/thinking_update, notice, retry_*, queue, compaction_start,
  answer_model) are dropped — final messages supersede them, and pi's
  per-message `usage` supersedes our stats polls; timestamps are interpolated
  monotonically between `step_runs.created_at`/`updated_at` (legacy events had
  none); the id/parentId chain is linear; `.tmp`→rename so a crash cannot leave
  a partial file.
- Tool policy is deny-by-default (`pi/tool-policy.ts`): an allowlist replaces the
  whole selection, so a forgotten entry is a lost capability. **An allowlist does
  not remove MCP tools** — `--tools` keeps every MCP tool unless an entry starts
  with `mcp__`. MCP stays on for every step by decision. A read-only step is
  therefore held by the guard's name patterns, not by the spawn: pi names an MCP
  tool `mcp__<server>__<tool>` with every non-alphanumeric character replaced by
  `_`, so a new mutating MCP server needs a pattern in `read-only-extension.ts`.
- `room_*` is never offered to a step agent, in **every** topology, and no spawn
  sets `PI_AGENT_ROOM` — `stepAgentEnv` strips an inherited one, so a reinstalled
  rooms package cannot auto-join a worker. `stepExcludeTools()` is the one policy
  and every engine spawn passes it as `excludeTools` — single steps, staged
  workers/coordinators/final lead, devops, manager, retro. A spawn that builds its
  own options object must carry it.
- `sessionArgs` passes `--approve`. A step's cwd is the engine-owned issue
  workspace (`step-execution.ts` `agentWorkingDir`, devops `workspaceDir`, manager
  `hostDir`), never a checkout: pi reads project resources from `cwd/.pi/*` and
  `.agents/skills` of its ancestors only, and the repositories sit *inside* cwd as
  subdirectories, so their own `.pi/extensions`, `.pi/settings.json` and
  `.pi/mcp.json` are out of reach whatever the saved trust decision says. RPC has
  no trust prompt, so the flag makes the decision explicit instead of inherited
  from `defaultProjectTrust` or a folder the human once trusted.
- Trust is what pi-lens reads (`isProjectTrusted()`). `--approve` is what keeps a
  step trusted: without it pi-lens refuses catalog LSP spawns, project PATH
  entries (`node_modules/.bin`, `bin/guards`) are stripped, and project
  linters/formatters and tool installs are refused; the "pi has not trusted this
  project" banner cannot be silenced separately — pi-lens keeps no second trust
  setting. Isolation is held by the guard extensions, `PI_SUBAGENT_SCOPE=user`,
  `PI_SKILL_ALLOW` and `PI_OFFLINE=1`, not by the trust flag. What would break it:
  a `.pi/extensions` or `.pi/settings.json` appearing in the issue workspace
  itself, or a step whose cwd becomes a checkout.
- The image's global `~/.pi-lens/config.json` carries `lsp.serverOverrides`
  pointing at image-owned binaries (typescript-language-server + a store-pinned
  tsserver, gopls, bash/json/html/css, opengrep/typos/marksman): it pins the
  versions a step gets; its `trustAllowed` is belt-and-braces, not the thing that
  lets an LSP start. ast-grep needs no override: its in-process napi runner keeps
  the project-aware baseline rules an LSP override would drop.
- The model probe is the one spawn that refuses project resources
  (`PROBE_ARGS`, `pi/models-probe.ts`): `--no-approve`, `--no-extensions` and
  `--no-mcp`. It only lists models, so it needs neither pi-lens nor a server.
- `extension_error` carries `extensionPath` and the hook name
  (`extensionErrorText`, `pi/rpc-events.ts`): pi reports a throwing handler only
  for the hooks it wraps (`message_end`, `tool_result`, `user_bash`, `context`,
  `register_*`, `turn_end`).
- `tool_call` is **not** wrapped: a raise there becomes an error tool result, so a
  guard that dies mid-step blocks the tool — fail closed. The residue is a
  `tool_execution_end` with `isError`, no `extension_error`.
- A grilling round rides pi's `editor` dialog, not a new wire method: the
  `extension_ui_request` union is one question → one answer with no batch shape.
  `round-extension.ts` passes the whole round as prefill; the frontend
  (`round-format.ts` + `InlineQuestion`) parses it into one field per question,
  pre-filled with its recommendation. Submitting unchanged accepts all.
- Timeout handling is a ladder of attempts, each with its own grace window
  (`workflow/timeout.ts`): a live but silent run must be killed, an attempt in
  flight must not let the window fire twice.
- A summarization retry arrives pi-native (`summarization_retry_scheduled`,
  `summarization_retry_attempt_start`, `auto_retry_*`). The closed sets are
  `SummarizationRetrySource` and `CompactionReason` (`shared/src/status.ts`);
  `interpretSession` (`frontend/src/components/session-view/pi.ts`) folds an
  origin-only retry into the open one. The ingest choke point is
  `isPiLiveEvent`/`parsePiLiveEvent` (`frontend/src/api/sse/guards.ts`): a known
  type must pass its guard, an unknown type passes as `UnknownPiEvent` — forward
  compatibility with a newer pi.
- Abort closes the session, then produces an `aborted` result. Every run must
  terminate: a crashed or hung pi must never leave a step `running` forever.
- A step's status comes from evidence, never silence (`stepRunOutcome`). Two
  absences are failures: the model never answered, and no **fresh**
  `.issue-step-result.json`. Only the task manager may set
  `requiresStepReport: false`. `aborted` outranks every other signal.
- `modelReplied` means "some evidence the model answered": `sawAssistantReply`
  **or** `stats.assistantMessages > 0`. `undefined` is unknown, never silence
  (`pi/rpc-session.ts`).
- `answer_model` names the model and effort that actually answered
  (`responseModel`, `providerThinkingLevel` from `message_end`), emitted on change
  only — otherwise a virtual model resolving elsewhere looks like the request.
- Keyed UI state holds **one slot per key**: `setStatus`/`setWidget` arrive as
  `extension_ui_request` and `interpretSession` keeps last-value-per-key in a
  Map. A widget's slot includes its placement: the same key above and below the
  editor are two widgets.
- **There is no in-memory transcript buffer.** The events array, its
  4MB/2MB/256KB byte budget and `capSessionEvents` are gone from
  `pi/agent-session.ts`; the snapshot carries `notices` (the truncation signal)
  and the 512K stdout/stderr tails, never a transcript. History is pi's file
  (above), read on demand.
- Cost carries provenance: `SessionCost.fromProvider` is true only when every
  contributing usage was billed; absent means a catalog estimate, printed with
  `≈`. Sticky-false across a session (`pi/registry/usage.ts`); an aggregate is
  provider-reported only when every part is (`sumSessionStats`).
- A failed run without a report persists a synthesized `fail` carrying the reason
  (`STEP_FAILURE_TEXT`, `workflow/step-failure.ts`). A `pass` from a run whose
  model never answered is overwritten the same way. Any other failure keeps the
  agent's report.

## 4. Database

- SQLite `NULL` does not conflict in a `UNIQUE` index, so iteration-level and
  issue-level step runs need **two** partial indexes
  (`step_runs_iteration_step_attempt_unique`,
  `step_runs_issue_step_attempt_unique`). One combined index misses duplicates.
- The `step_runs` rebuild runs with `foreign_keys = OFF` — `DROP TABLE` would
  cascade into `step_outputs`. Indexes are created after the migration.
- `step_outputs` holds the stdout/stderr tails; the live log is SSE only. Never
  read stdout back from memory after a restart. Transcripts are NOT in the DB:
  agent history is pi's session JSONL (§3), read on demand.
- **Questions and notices are domain stores, not transcript.** `step_questions`
  (unique `(step_run_id, question_id)`, nullable `iteration_id` — issue-level
  runs have none) and `step_notices` (level, reason, message) exist because pi
  does not persist extension UI requests: its `custom` entries hold only
  `codemode-store`. Writes happen at the repo chokepoints (`appendStepRunEvent`,
  `createStepOutput` → `step-domain-events.repo.ts`) because
  `StepRunStore`/`WorkflowDeps` carry no db handle — one write point covers
  solo/staged/devops/manager. DDL is `IF NOT EXISTS` + schema only (`createDb`
  execs the DDL before `runMigrations`), following the `question_answers`
  precedent.
- Notices are NOT `feedback`: feedback is retry-prompt text consumed by
  `prompts/feedback.ts`, resume and the UI; notices are a multi-row structured
  log. Refine-gate notices stay SSE-only — persisting them would change
  behaviour.
- API timestamps are ISO-Z without milliseconds. They carry second precision, so
  chronological lists tiebreak on `rowid`, never on the random uuid.
- Row coercion lives in `db/rows.ts`; JSON state files go through
  `util/json-file.ts#readJsonFile` — unreadable content reads as empty and the
  caller's parser decides the shape. `tryParseJson` returns `unknown`, so every
  call site narrows itself. Neither is a `utils.ts` grab bag.
- Tag run instructions are not invalidated by `updateTagRunInstructions`: the file
  holds ports and volatile output, so analysis would rerun every iteration.
- `ManagerChatStatus` is a frozen object in `db/schema.ts` next to the
  `manager_chats` table it types; the wire strings (`running|success|failed`) are
  unchanged. The frontend counterpart keeps a type-position union and compares
  through shared `RunState` (§8).
- Migration order has one owner: `db/migrations.ts` is the runner. The split into
  `column-migrations.ts` (declarative column tables) and
  `report-manager-migration.ts` (the `report`→`manager` key rename, idempotent —
  a no-op once no `report` key remains) preserved both the order and the
  idempotency. The load-bearing sequence — dev-server seed before its partial
  index, the `step_runs` rebuild with `foreign_keys = OFF`, the key rename last —
  lives in `runMigrations` alone; a table file must not grow its own ordering.

### DDL vs drizzle schema

`db/ddl.ts` is the source of truth for existing databases, `db/schema.ts` the
drizzle surface. When they disagree the DDL wins and `schema.ts` is corrected —
never the reverse, never through a migration. `devops_model`,
`devops_thinking_level` and `worker_count` are missing from the DDL on purpose
(added by `ensureIssueColumns`/`ensureIterationColumns`). `step_runs_*_unique`
comes from `STEP_RUN_UNIQUE_INDEXES`, not from the DDL — not drift. Aligned in
`schema.ts`: the `ON DELETE CASCADE` keys on `issue_repositories.issue_id` and
`iterations.issue_id`, plus `issue_files_issue_id_idx`,
`issue_files_iteration_id_idx` and `retro_runs_created_at_idx`.

### Dev-server entry point

`issue_repositories.dev_server` names the one repository whose `DEV_SERVER.sh` the
engine starts. `bootstrap_enabled` only means "generate instructions and install
dependencies". Cardinality 0 or 1 per issue, held by the partial unique index
`issue_repositories_dev_server_unique`.

- The migration seeds the flag **only when it adds the column** (`MIN(rowid)`
  among bootstrap rows). A re-run must not re-seed — that rolls back a human
  choice.
- The index is created **strictly after** the seed: old databases hold several
  bootstrap rows per issue.
- The index is **not** in `ddl.ts`, even though the column is: `createDb` execs the
  DDL before `runMigrations`, and SQLite validates a partial index's `WHERE` even
  under `IF NOT EXISTS`, so a pre-column database dies at startup with
  `no such column: dev_server`. A conditional index on a migrated column has
  exactly one creator: the migration.
- `setDevServerExclusive` is the only in-place writer: it clears the issue then
  sets one row inside the caller's transaction, so it takes the transaction, not
  the client. Insert paths write the column directly and must hold the same rule.
- Deleting the entry row never promotes another. Zero entries is a valid state
  until a human picks.
- The column is the only source of truth: routes and the apply pipeline re-read
  `issue_repositories`. Never carry the entry point as a separate argument or
  cache it in a workflow input.
- `dev_server: true` requires `bootstrap_enabled`, rejected at validation (`400`)
  — the script is generated only for bootstrap rows.

### `workspace_missing` means a missing checkout, not a missing folder

- The flag answers "does this task still have work to do": true when a stored
  repository has no usable checkout — `findCheckoutFor(hostDir, row)` returning
  anything but `ready` (`issues/mapper.ts`, `git/checkout.ts`). Zero repositories
  is always false. Its five readers are the mapper, `git/prepare.ts`,
  `prepare-issue-workspace.ts` (`clonesReady`), `repos-apply.ts` (empty-delta
  repair) and `devops-targets.ts`. A user-visible flag reading a different gate is
  how this class of bug starts.
- **A clone's directory name is not part of the contract; its
  `remote.origin.url` is.** The canonical name is trusted by position for a
  *reference* row only; any other directory counts when its origin URL matches
  (`isSameRepository`, depth ≤ 3, ≤ 400 directories, dot-dirs and `node_modules`
  skipped). The fallback walk is memoised per workspace per lookup; the canonical
  directory is re-inspected every call.
- A repository found under a non-canonical name is used **there**, so a
  `create_mr = 1` row at `reference/bw-clients` would be pushed from that
  directory.
- A shallow (`.git/shallow`) or partial (`partialclonefilter`, `promisor`) clone
  counts as existing but is never eligible as the **working** directory of a row
  the engine builds, analyses or pushes (role = `bootstrap_enabled != false` or
  `create_mr = true`, private inside `findCheckoutFor`).
- The role travels **with** the URL: `GitPrepareInput.repositories` is a list of
  `RepoToPrepare`, not parallel arrays, so no index can silently mean "not full".
- An incomplete canonical clone of a build row is completed **in place**
  (`git/repair-checkout.ts`): `fetch --unshallow`, or unset
  `partialclonefilter`/`promisor` then `fetch --refetch`. In place because readers
  derive `<dir>/<repoName>` from the URL and a second copy doubles peak disk. If
  still incomplete, prepare raises a named failure, never a working directory on
  a broken object store.
- Every recognised checkout gets the hygiene (`core.longpaths`, `index.lock`
  removal), non-fatally: a read-only reference must not abort a prepare.
- Two failure reasons, joined by a semicolon and a space in `step_runs.feedback`:
  `клон отсутствует: <name>` for absence, `клон неполный (shallow/blobless): <name>`
  for a clone that cannot serve as the working directory. One string for both
  sends the operator looking for a directory that is right there.
- Known limit: `iteration-dev-server.ts`, the artifact readers in `repos-apply.ts`
  and `routes/issues/report.ts` still derive a directory from the URL name. All
  read inside the entry checkout, which is always cloned canonically, so none is
  reachable today; a hand-moved entry checkout would expose them.
- The chip «Файлы задачи отсутствуют» (`task-detail/WorkspaceMissingBadge.tsx`,
  extracted from `TaskHeaderCard.tsx`; the badge takes no props and owns its
  `useId`) is a `span` with `role="note"`: the accessible name is the visible label, the
  diagnosis reaches assistive technology through `aria-describedby` on an
  `sr-only` node, `title` is the mouse tooltip. `aria-label` on a role-less span
  is prohibited and replaces the visible name — deleting the attribute alone is
  not enough, the name then falls back to `title`. Date chips and the token row
  carry label words as `sr-only` text instead.
- The token row is gated on non-zero summed totals, not on "a stats object
  exists"; individual zero cells inside a non-zero row stay visible. The speed
  cell reads the same predicate.
- Pin assertions on the **channel** you are protecting: a visible-text assertion
  stays green through an accessible-name hijack. Assert the name, not the text,
  when the name is the contract.
- The mapper reads repositories in eight columns and iterations in fifteen,
  because it runs for every issue of every list call. Dropping a column is a
  compile error, so a future wide column surfaces as a type error.

### The legacy PUT is a second writer of the entry point

`PUT /issues/:id` deletes and re-inserts every repository row, so exclusivity
there is structural. It must not decide the entry point: an explicit
`dev_server: true` wins; otherwise a row omitting the flag that matches a stored
entry row on `(repository_url, branch_name)` keeps it; otherwise no entry row. Two
explicit entry rows are refused with `409 multiple_dev_servers`.

- The check lives in the route, not in `updateIssueRequestSchema`: `parseBody`
  maps every zod issue to `400` with no `code`, so a schema rule cannot produce
  the required answer.
- The guard refuses instead of choosing for the operator; the index is the last
  line, not the first response.

**The draft gate stays for every body except a title-only one.** The PUT is a
whole-task editor, and several of its fields are read LIVE during a run, so editing
them mid-run corrupts it:

- `repositories` rows are deleted and re-inserted with new UUIDs
  (`routes/issues/issue-crud.ts:137`, `:189`). A live prepare holds the old row ids, so
  a `run_instructions` write targets a vanished row and no-ops with
  `no issue repository` (`workflow/db-adapters.ts:44`). The dev-server entry is
  re-read live at every run and resume (`workflow/iteration-dev-server.ts:117`, `:121`,
  called from `workflow/run-issue-iteration.ts:55`), so a changed entry flag stops or
  restarts the server mid-run. MR entries live on `issues.merge_requests` keyed by
  their own URL and tagged with `repository_url` (`workflow/merge-requests.ts:52-57`),
  so they survive a same-URL re-insertion; a PUT that swaps `repository_url` leaves the
  stored entry pointing at a repository no longer in the list.
- `tag_id` is read live at prepare (`workflow/prepare-issue-workspace.ts:307`) and in
  the devops session (`workflow/devops-session.ts:62`).
- `step_models.manager` / `step_thinking_levels.manager` are read live at manager spawn
  (`workflow/manager-spawn.ts:37`, `:39` → `workflow/manager-settings.ts:13`, `:52`).
- `pipeline_steps` is the crash-recovery fallback when an iteration's own steps are
  empty (`workflow/iteration-queue.ts:170`).

The title-only bypass (`routes/issues/issue-crud.ts:71-72`) keys off the **raw**
request body (`Object.keys(request.body)`), not the zod-parsed one: zod strips
unknown keys, so a junk extra key would otherwise evade the gate — `PUT {title,
anything}` on a non-draft answers `409` again. The bypass is safe precisely because
`title` is display/prompt-only and snapshotted at launch
(`workflow/start-iteration.ts:92`, `:286`); a running iteration never re-reads it, and
a title-only body touches only `title` and `updated_at`. Every other body still
answers `409 'only draft issues can be edited'` plus the
`'issue already has iterations — not a draft'` conflict (`routes/params.ts:29`).

### Run instructions belong to the issue's repository row

`RUN_INSTRUCTIONS.md` is generated per task checkout, so it is cached in
`issue_repositories.run_instructions` / `run_instructions_status`, and
`RunInstructionsPort` is keyed by `issueRepositoryId`. `getCredentials` stays
keyed by URL — credentials belong to the account. Reading prefers the row and
falls back to the registry mirror; writing targets the row by id and mirrors by
URL afterwards.

- `id` is required in `RunIterationInput['repositories']`: making it optional
  moves `undefined` into the runtime and takes the compiler from the producers.
- Accepted consequences: `saveFailed` clears row and mirror; two rows of one URL
  share the registry cache until each generates its own; the mirror writes every
  registry row matching the URL.
- The legacy `PUT` carries the pair over by `(repository_url, branch_name)` inside
  the same transaction, matched with `isSameRepository` — browse and clone forms
  of one link must not lose the cache.
- Columns are added by migration and backfilled only for rows still
  `NULL`/`unknown`, so a re-run never overwrites an operator's change.
- The preparation skip is keyed on **both** the row's status and
  `RUN_INSTRUCTIONS.md` in that checkout. Status alone lies: the backfill and
  `getStatus`'s fallback can report `generated` for a row never analysed, and
  `DEV_SERVER.sh` cannot be inherited — it lives on one clone's disk.
- The same condition decides whether a `post-prepare` devops run is recorded at
  all: the step_run opens at the spawn point (`openDevopsSession`, immediately
  before `deps.devops(...)`), not before cloning. **A `running` devops row implies
  an agent.**
- `resolveDevopsTargets` resolves each target once with `findCheckoutFor` and
  hands the resolved relative directory to the agent, `clearDevOpsArtifacts` and
  the entry dev-server. `runDevOps`'s `repoPath` is **required** — an optional one
  defaulting to the name lets a caller reassert the canonical-name assumption.
  `repoName` stays the name used by `{{REPO_NAME}}` and
  `{{REPOS_REQUIRE_DEV_SERVER}}`.
- `POST /issues/:id/devops` deletes both files first, so a manual restart passes
  the gate by construction; the edit path never consults it.
- Mutual exclusion during preparation is an **in-memory claim**
  (`workflow/prepare-claim.ts`), taken synchronously and released in `finally`.
  It is deliberately not a `step_run`, so a `running` devops row still implies an
  agent. It carries a deadline: `createActiveRunWatch(staleMs)` prunes anything
  quiet for `SESSION_STALE_MS`, so a hung clone cannot wedge the task.
- Exclusion is **two-way at the acquisition point**: `openDevopsSession` answers
  whether the slot was acquired, and the preparation latches and reports
  remaining rows as `пропущен` rather than starting a second agent. Not a gate at
  `start-iteration.ts`: a manual run can start after the entry check.
- A deferred run is recorded, not hidden: `runDevopsAgent` answers
  `{outcome, reason}`, `applyRepositories` closes its marker as `skipped` with the
  reason in `feedback`, and `syntheticDevopsNotice` reports `skipped` alongside
  `failed`. `statusFromRun` maps `skipped` to `RunState.idle` — an unmapped status
  falling through to `running` is how a run that never happened looks live.
- `DevopsNotice.status` is read from the row that won the ordering, never
  inferred; `null` for a `running`/`success` marker means nothing to report.
- A dev-server failure with no agent behind it is a **terminal** row
  (`createFailedStepRun`, `step = devops`, `iteration_id = NULL`,
  `context = 'post-prepare'`), because `workspace_progress` is not persisted.
- Devops reuses one pi session (`issue.<issueId>.devops`) across attempts, so a
  run whose agent settles without new events (instructions already cached) still
  reports success from the existing `RUN_INSTRUCTIONS.md`. There is no transcript
  to inherit or cap: on a **success** run with no transcript of its own,
  `GET /issues/:id/devops/run` answers with the latest prior real devops run's
  `sessionId` (`previousDevopsSessionId`, keyed by issue and excluding the
  current run — the run-selection query is kept, event copying is gone). A failed
  no-op keeps its own empty session — inheriting a prior success would mask the
  failure.

## 5. SSE

- The frontend event-type union must cover the **whole** shared union; a missing
  member silently drops live events.
- `step_event.data` is `JSON.stringify` of the **raw pi live event**
  (`message_start/update/end`, `tool_execution_*`, `turn_*`, `agent_*`,
  `compaction_*`, `auto_retry_*`, `queue_update`, `extension_ui_request`, …).
  The envelope `SSEEvent` is unchanged and carries the routing ids — `stepEvent`
  no longer wraps `{stepRunId, agentId, event}`. The translation layer
  (`rpc-event-map.ts`, `rpc-content-stream.ts`) is deleted; `rpc-parser.ts` is
  passthrough plus domain extraction.
- **Domain signals are the documented exception on `step_event`:** `usage`,
  `stats`, `notice`, `answer_model`, `question_answered` and the synthetic
  needs-input `question` have no pi-native source and feed the roster, settle
  and the UI, so they still ride `step_event` as our own shapes
  (`pi/session-signals.ts`). Pi dialog questions ride `extension_ui_request`.
- The response flushes its first byte explicitly, or a proxy buffers headers and
  `EventSource` never opens.
- A backend restart leaves the vite proxy connection half-open: the browser-side
  TCP stays alive, `EventSource` stays OPEN and receives nothing, no error ever
  fires. Every SSE response therefore writes a comment ping (`: ping`, 15 s,
  `openSse`) to keep the proxy flushing, and the issue/agent subscribers run a
  silence watchdog (`subscribeWithWatchdog`): comments never fire `onmessage`,
  so 45 s without a message closes and recreates the `EventSource`, with
  1/2/4/8 s capped backoff while still silent, reset on the first message.
  Reconnect alone is not enough: events published during the dead window are
  lost, so every recreation fires `onReconnect`, which bumps the refresh tick
  and invalidates the issue, iterations and step-runs queries (and refetches
  the agent list) to resync REST state.
- **Every channel subscriber goes through ONE backpressure guard**
  (`subscribeWithBackpressure`, `routes/stream/channels.ts`). A hijacked SSE
  socket has no Fastify timeouts, so an unread client grows the socket write
  queue 1:1 with what we push. The guard gives **120 s grace** from the first
  non-flushed write, cancelled on drain — a reload/navigation survives because
  the frontend watchdog reconnects — plus a hard **32 MB `writableLength` cap**
  as a firehose net. Kill is unsubscribe + destroy, per connection only. Ping
  comments stay outside the guard.
- Streams are filtered by agent/session id; a room event must not leak.
- `stream: 'mr'` and `'stdout'|'stderr'` are separate channels. Synthetic run ids
  are `issue.<issueId>.devops` / `.manager`, not `{issueId}/devops`. The run id and
  the SSE filter key must match exactly.

## 6. Report artifacts

- The ENGINE mechanically collects **`report.json`** and renders **`report.html`**
  (§2); the **task manager** («менеджер задачи») authors **`report.md`**. The
  manager is a task-attached agent outside the pipeline (like devops,
  `IssueRunKind.manager`), an advisor/delegator that gathers, answers and
  summarizes — it never edits code. It runs automatically after a terminal
  iteration (`emitIterationReport` → `spawnManagerAgent`) and on demand
  (`POST /issues/:id/report` → `runManagerAgent`). HTML is always engine-rendered
  (`workflow/report-render/`) — never ask the manager for HTML.
  The same manager answers chat questions (`IssueRunKind.managerAsk`, below).
- `report.md` is the brief human summary in Russian (verdict first + итог + MR
  links + key findings + `changeClass`); full detail stays in `report.json` and
  the step JSON. The manager composes it in ONE fast pass from the step texts
  inlined into its prompt — the step JSON (summaries, findings, decisions), the
  `.<step>.md` narratives and `TASK-NOTES.md`. Its tools are write-only: no bash,
  no git, no file exploration, no re-verification — the old report agent that read
  files from disk and looped tools for minutes is removed. The change set is never
  re-derived with git. Brevity applies to artifacts (`artifact-style` is
  brevity-first); diagrams are optional. The engine gallery carries only the
  shots this iteration's step reports cite (`referencedScreenshots`), never the
  whole screenshots directory. The refs come from model-written text, so each is
  containment-checked against the screenshots directory before collection (§9).
- `/report/status` answers from the newest `step_runs` row with
  `iteration_id IS NULL`, never from files (`statusFromRun`,
  `routes/issues/latest-run.ts`). File presence is a fallback for an issue that
  never ran. A `running` row whose session is gone and stayed quiet is closed by
  `abortStaleRun` — the DB row survives a restart, a live badge does not.
- `report.json` is optional: a broken companion degrades to a warning, never a
  lost page.
- `readMergeRequestsChecked` (`iteration-report-engine.ts`) keeps three states
  for `result.json`'s `merge_requests`: absent stays silent, valid yields links,
  malformed sets the marker — never folded into absent. The manager prompt
  surfaces `(result.json: merge_requests is malformed — unusable entries were
  skipped)` in `## Merge requests` (`manager-prompt.ts`), mirroring the
  `report-render/schema.ts` warning vocabulary; a partially malformed list keeps
  the valid links AND shows the marker.
- The renderer is split by job: `schema.ts` validates, `markdown.ts` renders and
  remembers citations, `diagrams.ts` draws SVG, `layout.ts` is the single pass
  deciding hero/answer/collapsed, `page.ts` assembles.
- Page composition is the renderer's decision: the leading `<h1>` and metrology
  line are lifted out, every execution-ish `<h2>` moves into one collapsed
  `<details>`, MR links are lifted to the header, diagrams follow the answer. A
  diagram whose title looks like process is routed into the collapsed block. The
  first screen is the answer.
- Execution details do not replay the run. Transcripts live in pi session files
  (§3) and render on the task page; the report keeps only what outlives the run.
- Diagram kinds are `flow`, `bars`, `matrix`, sanitized `svg`. There is
  deliberately no timeline kind.
- Screenshots are cited where they prove something; a mention becomes a figure at
  that spot and marks the file used. Only uncited files reach the closing gallery.
  **Base64 must never pass through a tool call** — the argument gets truncated.
- Inlining is a step of the run (`embedReportScreenshots`), not a manual repair. A
  page with `data-slot` after the run is a pipeline bug.
- Screenshots are not lazy: `loading="lazy"` on an image with unknown intrinsic
  size gives a zero-height box the browser never loads.
- Output is one self-contained file that opens from `file://`. No external
  fonts/CDN/scripts; the negative-test scan is `backend/test/report-render.test.ts`.
- Before each emit/run the previous pair is archived to `<task>/reports/<ISO-ts>/`,
  so the next report is always written fresh.
- `activeManagerRuns` is an issue-keyed `Set`; check and `add` are synchronous, so
  a concurrent run is refused with `409`. An orphaned manager run whose pi is gone
  is resumed by `resumeOrphanedManagerRuns`.
- **Artifact responses stream** (`createReadStream`): `ResultArtifactResponse`
  carries `{path, size, contentType, filename, source, mtime}` — never bytes —
  and resolution is stat-only. Buffering a large `report.html` through
  `readFile`→`reply.send` multiplies heap per concurrent request; streaming keeps
  it flat. Headers (`x-artifact-source`/`x-artifact-mtime`/`x-artifact-warning`)
  are computed BEFORE streaming: Fastify flushes headers on the first chunk.
  Stream errors are handled by Fastify's `eos` — an ad-hoc `.on('error')` is a
  second handler on the same stream. The tar archive route intentionally
  materialises buffers.
- Warnings reach the UI through `/report/status` and the `x-artifact-warning`
  header. Header values are ASCII, so a non-ASCII warning is percent-encoded —
  otherwise Node rejects the header and `/result` answers `500`.
- The manager run renders through the **same card as a pipeline step**
  (`RunOutcome` / `RunStatsLine`). Its `report` field is a proper `StepReport`
  (`status` + brief Russian `summary` + `changeClass` + key findings), so the card
  shows the manager's real verdict and summary, not a synthesized fallback.
  The `summary` is the manager's Russian `## Итог` section from `report.md`,
  capped by `briefSummary`; without an Итог section it falls back to the
  engine's `doc.summary`.
- `POST /report/reembed` rebuilds the page from existing authored files; refuses
  without `report.md` (409) or while a run is active, and never touches them.
- «идёт прогон» derives from server status, not a local flag; after three failed
  polls it says unknown. `getReportStatus` validates the payload shape — a foreign
  object is an error, not a silent `running`.
- Model-leak detection scans the **authored** files only; the page inherits them.
- Report model/thinking resolution has one source for both entry points
  (`managerModelFor`/`managerThinkingLevelFor`): the issue's explicit
  `step_models.manager`/`step_thinking_levels.manager`, then the iteration's
  merged `step_models.manager`/`step_thinking_levels.manager`, then (model only)
  the iteration model.
- **Chat mode** (`IssueRunKind.managerAsk`): the user asks questions in a modal
  in the report section; each question spawns a FRESH read-capable manager
  (tools `read`+`bash`, extensions `propose_iteration`/`append_task_notes`,
  skill `task-manager`, prompt `prompts/manager-chat.md`). The step texts,
  verdict, MRs and `TASK-NOTES.md` are inlined; repo reads ground the answer,
  while edits, builds and tests stay with iteration steps. The chat row persists
  question/answer/status/ask_run_id plus `sessionId` — never a transcript: the
  full session is pi's file under the constant id `issue.<issueId>.manager-ask`
  (§3, §8). Chat never flips the issue status; one active ask per issue. The route's `isManagerAskActive` pre-check is advisory —
  the binding claim is the synchronous check+mark inside `runManagerAskAgent`
  (`skipIfActive` → `markManagerAskActive`, the same guard shape as
  `activeManagerRuns`); the loser of a concurrent ask settles its own
  `manager_chats` row `failed` exactly once and never spawns.
- `propose_iteration(context)` surfaces a confirm question through the existing
  question → `extension_ui_request` → SSE → `InlineQuestion` path;
  `POST /issues/:id/manager/ui-response` handles the answer — «Да» creates an
  iteration via `createNextIteration` with the proposal as `context`, «Нет»
  creates nothing. The manager proposes; the engine starts. The pending proposal
  is also kept in memory: `GET /issues/:id/manager/chat` returns
  `pending_proposal` — a NON-CONSUMING peek (`peekPendingProposalForIssue`) of the
  latest unanswered proposal for that issue, so a reload re-renders the same
  confirm question (§8). Unanswered proposals expire after
  `PENDING_PROPOSAL_TTL_MS` = 60 min, beyond the worst-case default stall + grace
  (15 + 15 min), so a live run's proposal is never pruned mid-flight.
  `takePendingProposal(questionId, issueId)` checks ownership BEFORE deleting — a
  cross-issue `ui-response` POST never destroys another issue's proposal.
- `append_task_notes` appends durable facts to `TASK-NOTES.md` — the shared
  task memory step agents already read and append to; a chat answer reads it
  first. The manager's behaviour in both modes lives in the `task-manager`
  skill (`agent-skills/task-manager/SKILL.md`).

## 7. Execution topology

- The planner's primary output is a decision, not a document. `plan.md` is the
  executor's brief, reaching execution as `Task brief`; the block always names the
  file as authoritative. The engine inlines the leading 12 000 characters
  (`REFINED_PLAN_CHAR_LIMIT`) at a **section** boundary (`MIN_EXCERPT`), names the
  sections that fell outside, and announces the truncation as a warning.
- The planner is not asked to fit the cap: length is never a rejection, and
  measuring or trimming the brief is not refine's job.
- `planShapeWarnings` surfaces a missing `plan.md` and a brief citing
  `file.ts:335` — the planner's boundary is prose, so its violation must be
  visible mechanically.
- Refine's three outputs have three readers and none repeats another: `plan.md`
  (executor), `iterations/<n>/.refine.md` (task manager), long-term memory (only
  what a later task cannot read from code). A decision in two of them becomes two
  sources that disagree.
- The planner decides **what** and why; the executor decides **how**. File paths
  are allowed for one purpose only: the ownership map keeping parallel workers off
  each other's files.
- `refine` is the single decision point for topology; the engine follows it
  deterministically. `parseExecutionPlan` keeps every declared stage and normalises
  only fields (missing `index` → `0`, unusable `executors` → `NaN`) so the gate can
  name the malformed stage instead of executing around it. Mode is `single` or
  `stages`; anything else is an unreadable plan and a planner error, never a silent
  single-agent run.
- One stage with several executors is a wave and skips the stage coordinator (N+1
  agents, not N+2). One stage with one executor is `single` and is rejected.
- The final lead's prompt is built for a coordinator `kind: 'wave' | 'stages'`
  (`buildStagedFinalCoordinatorPrompt`, `workflow/prompts/stage-prompt.ts`):
  `stages.length === 1` maps to `wave`, anything else to `stages`
  (`workflow/staged-resolve.ts`). `ExecutionMode` and this kind are two
  vocabularies for two layers — the plan decides topology, the coordinator
  decides shape (`REVIEW-EXCEPTIONS.md`).
- `worker_count` is a scheduling limit, not a plan limit: it never shrinks a plan.
  A plan declaring more parallel executors than the limit is **rejected**, not
  clamped, and refine re-runs with the exact cause (`executionPlanProblem`). The
  gate spends refine's own self-retry budget (`MAX_SELF_RETRIES.refine`, shared with
  refine crashes); once spent, `resolve` never starts.
- Stages are renumbered 1..N; order is stage executors → coordinator → next stage.
- Per-worker wave resume is an explicit one-shot flag, never inferred from
  feedback text: `runner.ts` sets `resumeWorkers` only on resolve's own crash or
  failed self-retry and clears it after the next attempt, so first runs and
  feedback-driven `retry_resolve`/`replan` restart every worker. A worker is
  skipped only when its `.issue-stage-<i>-worker-<n>.json` parses with status
  `pass`; its recorded summary is reused for the lead, which still runs after
  the wave. A single wave deliberately writes no `.issue-stage-<i>.json`
  aggregate: stage-level resume reads that file, and writing it would skip the
  whole wave on a feedback-driven re-run.
- If **all** wave/stage agents returned `pass`, `resolve` is never `aborted`.
- The coordinator is not started when there is nothing to coordinate.
- Per-repository failure reasons are reported separately, never collapsed.

## 8. Frontend

- `views/TaskDetail.tsx` is composition only (~400 lines); each stateful concern
  is one `use*.ts` hook in `views/task-detail/`. Add state to the hook that owns
  the neighbouring state, never to the view.
- `TaskDetail` mounts directly in tests, so it guarantees a `QueryClient`.
- The task list is not kept fresh by SSE: one `useQuery(queryKeys.issues)`, no
  `refetchInterval`, `TaskCard` chips are pure props. A background effect shows in
  the list only after the next refetch, so stopping a dev server patches caches by
  hand.
- `withDevServersStopped` (`tasks-list/format.ts`) nulls `dev_server_port` and
  `dev_server_pid` **together** in `localIssues` and the issues cache, and
  invalidates the detail. The badge is gated on the port alone.
- The header rename editor (`task-detail/TaskTitleEditor.tsx`) cancels on blur
  **outside the editor** — blur never saves. The `onBlur` handler checks
  `relatedTarget` against the editor container, so Tab into the ✓/✗ buttons keeps
  the editor open and both buttons stay keyboard-activatable (no `onMouseDown`
  preventDefault). It keeps the editor open with the user's text on error. There is no
  optimistic update: `useRenameIssue` invalidates the issue and issues-list queries on
  success (`stores/queries.ts:252-253`). SSE carries no title; the rename is REST-only,
  so the list stays fresh through that invalidation, not an event.
- `src/index.css` is hand-written, `src/animations.css` holds keyframes;
  `frontend/dist/assets/*.css` is generated — never edit it.
- All HTTP goes through `api/client.ts`; `api/endpoints/*` is internal, not a
  second public surface.
- Modals close on Escape through `hooks/useEscapeKey`; the frame (overlay,
  `role="dialog"`, `z-50`, close, Escape) lives once in `components/ModalShell.tsx`.
  A modal drawing its own overlay is a bug.
- A run's result renders through one component, `RunOutcome` + `RunStatsLine`.
  `prefix` names the `data-testid` family and nothing else, so a new run kind is a
  prefix, never a fourth renderer. A transcript sits behind «Развернуть», never
  as a permanent block above the frame.
- Live step status from SSE wins over the `stepRuns` snapshot, which is not
  updated while a step runs.
- Tool rows read like the pi TUI, not like a JSON inspector: the collapsed
  header carries a one-line summary of the call (`session-view/tool-summary.ts`
  `toolCallLabel` — bash command + timeout, codemode first script line,
  read/edit/write path with the read line range, grep/find pattern and scope,
  skill id, subagent agent + task; unknown tools fall back to the first
  meaningful string arg, then compact JSON), and the result header carries the
  first non-empty output line (`toolResultLabel`). Expanding bash/codemode shows
  the raw command/script (`toolCallBody`), every other tool the pretty-JSON
  args. Labels are capped at 120 chars and ellipsized by `.session-tool-label`;
  the static words `arguments`/`result` survive only as empty-args fallbacks.
- Extension `status` text carries ANSI SGR (pi-token-speed colors its TPS by
  speed tier). `session-view/AnsiText.tsx` parses truecolor/256/dim into styled
  spans; raw rendering shows escape codes, stripping loses the colors. Widgets
  are not converted yet — no producer emits ANSI there. Statuses render in the
  session footer (`SessionStatsBar`), never in the top info bar, and the footer
  renders even before any usage/stats data exists.
- `SessionStatsBar` is **two lines** (`.session-stats` is a column; each
  `.session-stats-line` is a wrap row). Line 1 is the session's own performance,
  groups joined by `·`: working phase word · elapsed timer · model ·
  `CTX n% ↑in ↓out ♻cache` · `avg n t/s`. Instant t/s derived from usage is
  gone — pi's `usage` carries no speed; the step footer (`RunStatsLine`) shows
  only `avg` from `run.stats`, and instant speed survives solely through the
  `tokenSpeed` status below. The `·` sits **between**
  those groups only — never inside the CTX/tokens group (icons `TokenUpIcon`,
  `TokenDownIcon`, `CacheIcon`, spaced) nor inside the speed group. Line 2 carries
  every other extension status (pi-lens, …) as bordered chips with a
  `key:` label, rendered through `AnsiText` so their color survives.
- The instant speed on line 1 is the `tokenSpeed` status (`SPEED_STATUS_KEY`),
  shown **bare** — `SpeedValue` drops the plugin's `⚡ TPS:` prefix and icon and
  normalizes `tok/s`→`t/s`, but keeps the plugin's tier color by rendering the
  colored measurement segment (`parseAnsi`) rather than plain text. The `--`
  placeholder stays `--`. This is the one status keyed by name; all others are
  generic line-2 chips.
- The live session card is one shared component, `components/LiveSessionCard.tsx`,
  rendered by both `RunOutcome` and the agent card `StepAgentTabs`; it pins
  this footer below the scroll area via `AutoScrollBox`'s `footer` slot: one
  bordered card whose footer carries the working phase + timer (`SessionStatsBar`
  `showWorking`), the stats, the statuses, and the LIVE toggle (absolute right).
  `SessionView` `hideWorking` suppresses the in-scroll working indicator so it is
  not duplicated. The common step footer (`RunStatsLine`) keeps the step aggregate
  from `run.stats`, never the coordinator's per-session usage.
- **pi's format IS the contract — there is no legacy adapter.**
  `components/session-view/pi.ts` `interpretSession({entries?, events?})` is ONE
  fold from pi session entries + pi live events into the render-only view model
  (`SessionViewItem`, `session-view/types.ts`); block components are unchanged.
  `message_update` deltas fold per `contentIndex` (pi's json.md "Reconstruct
  streaming messages"), `message_end` is authoritative; live↔history dedup keys
  on `message.timestamp` and `toolCallId`. `api/session-events.ts` and
  `session-view/analyze.ts` are deleted.
- **History loads on expand and is released on collapse/unmount.**
  `api/endpoints/session-history.ts` fetches NDJSON (LF-only split, 404 → empty)
  and `hooks/useSessionHistory.ts` aborts and clears when the path goes null;
  the live tail is everything after the boundary event captured on expand (the
  buffer's last event at that moment, matched by identity). An index offset is
  wrong here: the live buffer is a sliding 500-event window
  (`useIssueSubscription`), so once it is full at expand time an offset-based
  slice is empty forever — the modal shows history but no live stream. If the
  boundary event has slid out, the whole buffer is newer than the history
  snapshot and is shown in full. There is no
  permanent transcript cache — a collapsed modal holds no transcript in memory.
  The agent preview (`useStepAgentData`) loads the selected agent's history on
  selection (`/iterations/:id/agents/:agentId/session`; a worker's id IS its
  session id, the coordinator falls back to `run.<id>`), refetched once when
  the agent leaves `running`; history and live tail merge through the same
  fold dedup, so a finished agent's preview shows its session instead of an
  empty live card.
- Usage comes from pi: `sessionUsageOf` reads assistant-message `usage` (always
  present) and standalone `usage` entries; an all-zero usage means "no data" and
  renders no footer. An `answer_model` item is pushed per assistant message;
  `workingPhase` and the streaming `isLast` flag skip trailing `answer_model`
  so the last content block drives phase/streaming.
- A devops run is the same session as any step: its expanded modal target
  (`useStepLogModal`) sources history exactly like a step — pi session entries
  fetched on expand plus the live tail — and may carry the previous real run's
  `sessionId` (§4), not a bespoke `active: false` / persisted-only view.
- A manager-chat turn is the same session as any step: the chat modal is the
  full-layout `ModalShell` with `SessionView` + `SessionStatsBar`, not a bespoke
  card. The session id is CONSTANT per issue (`issue.<issueId>.manager-ask`), so
  the whole session is fetched and `splitTurnsByUser` splits it at user messages
  (preamble attaches to the first turn); turn i ↔ chats[i]. Nothing per-turn
  persists in the DB beyond the chat row (§6). The live tail is
  `liveEventsByRun[askRunId]` sliced at the offset captured on ask — the buffer
  accumulates across turns — and history refetches when `chats.length`/`active`
  settle. This index offset carries the same sliding-window hazard as the step
  modal had (empty live tail once the buffer is at the 500 cap on ask);
  unverified, left as is. The answer text is the fallback for a turn with no session.
- The iteration card's description (`iteration.context`) is collapsible:
  `IterationDescription` shows the first 5 newline-separated lines by default
  with a «Развернуть»/«Свернуть» toggle (`iteration-context` /
  `iteration-context-toggle`, `aria-expanded`). Five lines or fewer render in
  full with no toggle. The toggle stops click propagation so expanding the
  description does not also select the iteration.
- A question is eligible for active statuses **and** `needs_input`; a question of
  a finished run must not open the modal even unanswered.
- The `/result` HEAD probe distinguishes HTML from markdown and root from
  `iteration-snapshot` (`x-artifact-source`). A stale snapshot must never be
  presented as current, and markdown must not go into an iframe.
- Server answers are authoritative for questions after a reload: the feed reads
  `run.questions` (the `step_questions` store, §4) plus live
  `extension_ui_request`, and subtracts `answered_ids` from the independent
  `question_answers` table.
- The manager-chat confirm question survives a reload: `useManagerChat`
  synthesizes the same question event (id/title/message) from the
  `pending_proposal` peek when no live SSE question is present — the live event
  wins, and `answeredIds` suppresses both, so an answered proposal never re-opens.
- `getManagerChat` guards every field it reads (`chats` array, `active` boolean,
  `pending_proposal` shape) and throws naming the field on a malformed body;
  `sessions.ts` `promptIteration` likewise refuses a non-object body instead of
  folding it into `ok: true` / `'started'` — a malformed answer settles
  `ok: false` with the error.
- The manager-chat endpoint types keep a literal union in TYPE position
  (`ManagerChat.status`) and compare through shared `RunState` in value positions
  (`CHAT_STATUSES`, `chatAnswerText`). CODING_STANDARDS exempts type positions —
  the union is not a frozen-object violation.
- `report.md` presence is not readiness: readiness is "at least one completed
  iteration".
- Deep links fire once per mount; a ref suppresses re-renders.
- Deletion subscribes to SSE **before** `DELETE`, or the fast phases are missed.
- `DELETE_TIMEOUT_MS` is a **stall detector, not a total-duration deadline**: it
  re-arms on every phase and is cancelled once the DB record is gone. Container
  and workspace removal are best-effort background cleanup and can outlast it.

## 9. Workspace, files, security

- Attachment reads are confined to the task's `attachments/` folder (traversal
  guard, also in `bin/embed-screenshots.mjs`).
- Model-written report text is untrusted input: screenshot refs collected from it
  (`referencedScreenshots`) are containment-checked (`shotWithinDir` rejects
  absolute paths and `..` segments, then `path.resolve` + `base + sep` prefix),
  and `report-archive.ts` guards the copy source (`staysInside` on the session
  dir and the archive dir) — a hostile file name cannot read outside files. The
  archive is COPY-ONLY (§3): there is no delete target anymore.
- Agent history is per-issue (`<sessions root>/issue-<issueId>`, §3), OUTSIDE
  the workspace: removing the workspace does not remove it. Issue deletion owns
  the session dir too — history is deleted with the issue.
- The workspace root lives on the host bind mount so artifacts survive container
  re-creation; `/home/agent/.issue-resolver` sits on the ephemeral overlay.
- Archive order is deterministic (by `relPath`).
- The origin allow-list is one source of truth for CORS and mutating routes;
  wildcard is never propagated and the env is re-read every call. A mutating
  request whose `Origin` matches `Host` is same-origin — otherwise the UI works
  only on `localhost`. The dev-server proxy therefore sets `changeOrigin: false`.
- The entry port belongs to the system: `allocateDevPort` hands out one port per
  issue from 5100–5299 and stores it on `issues.dev_server_port`; a new iteration
  reuses it (`reserveDevPort`) and moves only when it is genuinely busy. A run
  that produced no `RUN_INSTRUCTIONS.md` gives the port back and clears the
  column. Upstream repositories take ports outside that range.
- Dev-server ownership is proven: `pidServesDir` reads `/proc/<pid>/cwd` (falling
  back to `ISSUE_RESOLVER_WORKSPACE`), and `.dev-server.pid` is trusted only while
  the pid is alive **and** its cwd sits inside the repo. A reused pid must never
  let a workspace adopt or kill an unrelated process.
- Killing is not the agent's tool: `pkill`/`killall`/`fuser -k` are banned outright
  (PATH shims, §12) — a pattern kill can take down this project's own UI. The only
  permitted signal is `DEV_SERVER.sh` through its pid file.
- `applyRepositories` takes only the **pre-edit snapshot** and re-reads the current
  row set to compute the delta. Passing the post-edit list gives the background
  job a second copy of the truth that goes stale against a concurrent edit.
- Editing repositories re-runs preparation for the **delta** only. A row that
  only lost `create_mr` triggers no agent.
- The dev server restarts when the entry moves or disappears, not when an
  unrelated repository changed. `stoppedUrls` = previous entry plus rows that left
  the list, never every row of the old list.
- `restartDevServerForIteration` stops the pid, releases the claim and nulls the
  pair **first**, then allocates: `reserveDevPort` probes with a real bind and
  would see our own listener. On failure the honest outcome is `null, null`
  **plus** a closed `step_runs` row, because `workspace_progress` is not persisted.
- Stopping releases the port only when the entry is gone; a moved entry keeps the
  port and its in-memory owner. Only `dev_server_pid` is cleared.
- Order is stop, then delete files: `readOwnedDevServerPid` needs the pid file.
- Cleanup is per row (instructions, `DEV_SERVER.sh`, pid, log). The url-keyed
  `repositories.run_instructions` cache is not cleared — it belongs to the
  repository, not this issue.
- A background apply never fails the issue: it marks only its own `step_runs` row
  (`context = 'repos-edited'`, `iteration_id = NULL`).
- The edit gate is "active **and** not orphaned", and the predicate differs by
  table: `step_runs` blocks while `pending|running` (`ACTIVE_STEP_RUN_STATUSES`)
  **and** `!isSessionStale(updated_at, now)` (the session refreshes `updated_at`, so
  freshness is liveness); `iterations` blocks `running|preparing` unconditionally
  and judges only `pending` by freshness, because nothing refreshes
  `iterations.updated_at` while a step runs. `issues.status` plays no role — a
  terminal issue with a dangling `pending` iteration is a route to re-running dead
  work. The crash shapes are closed at the source instead: a failed prepare marks
  the iteration `failed`, and `markIterationRunning` runs before the dev-server
  restart.
- Both gates run twice: before validating the list and directly before the write
  transaction. `remoteBranchState` between them can take ~10 s per row.
- `applyRepositories` writes its own marker row **before** touching the workspace
  and closes it with the outcome; every progress event touches it, and
  `prepareRepos` re-emits `running` every `SESSION_HEARTBEAT_MS`. A row the agent
  still owns is left alone — never sweep other people's rows.
- A synthetic `devops` row must never be mistaken for a run: contexts are closed
  in `shared` (`SyntheticDevopsContext`, `SYNTHETIC_DEVOPS_CONTEXTS` —
  `repos-edited`, `dev-server-restart`), both writers take their value from it,
  and the exclusion lives in the repository query, not the route. A failed
  restart row must be created already terminal.
- `GET /issues/:id/devops/status` carries an optional `notice`
  (`{context, feedback, at}`) for tasks whose only devops rows are markers, while
  `status`/`run` keep meaning "the last real run". It comes from
  `getLatestSyntheticDevopsRun` (four columns, never `listStepRunsByIssue`, which
  drags `events`); requires `status = failed` with non-empty feedback, trimmed at
  the edges only; orders by `created_at DESC, rowid DESC` while `at` reports
  `updated_at`. The `rowid` tie-breaker is load-bearing: `nowIso` has second
  precision. The key is omitted entirely when there is nothing to report.
- Saving an unchanged list repairs a missing checkout: an empty delta
  re-transfers stored rows whose checkout is not `ready`, using the same
  predicate `git/prepare.ts` uses to skip. Transfer-only, empty-delta-only, and
  it deletes nothing. The gate is disk presence, **not** `bootstrap_enabled`.
- `runDevopsAgent` derives paths, store and port **before** opening the session,
  so `startDevopsSession` is the last statement that can fail outside its `try`:
  registration in `activeDevopsRuns` is its final action and only
  `finishDevopsSession` removes it, so a throw between them locks the issue out
  permanently. The row's owner is its only writer.
- Port tests bind **real** ports, so they can redden for environmental reasons.
  Check `ss -ltnp` and `/proc/<pid>/cmdline` and re-run the file alone before
  believing a source regression. Both port-heavy files register every child and
  listener, wait for `exit` (a signal without the wait does not release the port
  in time), kill pid-file children before removing temp roots, and assert in
  `afterEach` that no originally-free port is occupied.
- Two rules for extending them: an ordering assumption needs at least **two**
  `await allocateDevPort` calls (a fresh allocator answers the first from a
  macrotask); where a case needs "some busy port", bind on 0 and read it back.
- The range is split per process: `portWindowForPid(pid)` = `5100 + (pid % 8) * 25`,
  25 wide; `assertManagedTiling` fails at load if the arithmetic breaks.
  `ISSUE_RESOLVER_PORT_RANGE_START`/`_END` override it and an unparsable pair is
  rejected **loudly** — a silent fallback changes the strategy without telling
  anyone.
- The window reduces probability, it is not isolation: equal `pid % 8` shares a
  window, and inside one window two processes hand out the same port while
  nothing listens. The interval between `allocateDevPort` and the first bind is
  the collision zone.
- Callers pass the claims other tasks hold: `listClaimedDevPorts(db,
  excludeIssueId)` feeds `claimedPorts` to the allocator, which still reads no
  database. The current issue is excluded so it can restart on its own port.
  This closes staggered starts, not the concurrent-read instant.
- Two deliberate asymmetries: `PORT_RANGE_LABEL` stays the whole managed range
  because `prompts/devops.md` tells upstream agents to pick *outside* it;
  `reserveDevPort` does not check the window, because a saved port must survive a
  restart.
- Capacity is 25 **live** dev servers per process, held until the task is deleted
  or stopped. The exhaustion error names window, slot, range and occupancy.
- An abandoned port claim is released on failure paths, conditioned on
  `dev_server_pid IS NULL` so a live server never loses its pair.
- Git has two timeouts: `GIT_CLONE_TIMEOUT_MS` (30 min) for transfers in
  `prepareRepos`, `GIT_TIMEOUT_MS` (300 s) for everything else including `push`
  and install. `ctx.transfer` vs `ctx.git`; the variable named in the error is
  part of the contract — naming the wrong knob sends the operator nowhere.
- The heartbeat lives in `prepareRepos` and `installDependencies`, not in
  `applyRepositories` (which already touches its marker on every progress event).
  20 s against a 120 s window is six beats per expiry. `installDependencies` has
  no progress of its own, so the reporter argument is the whole mechanism.
- `409 unknown_branch` means the remote has no such branch. The server's list
  comes from `repository_branches`, filled only by `POST /repositories/branches`;
  `git ls-remote` never runs on its own. The modal re-reads on exactly this code
  and reports `{attempted, loaded}`, because a 404 or 502 delivered no refresh.
- Rehearsing the route through HTTP needs `run_immediately: false`, and a local
  bare repository is reachable as `file:///…`.
- `stopDevServerProcess` refuses a pid that is not a positive integer **before**
  looking at cwd: it signals the process group, and `kill(-0)` is a signal to the
  backend's own group. The same rule guards `isProcessAlive`.
- `reconcileInterruptedRuns` clears `dev_server_pid`/`dev_server_port` for every
  issue whose stored pid is not alive, because a container restart kills the
  server without touching the row. It belongs here, not on the read path —
  `repos-apply.ts`, `iteration-dev-server.ts` and `devops-run.ts` read the columns
  directly. `updated_at` is deliberately not bumped.
- `toIssue` computes one `devServerAlive` predicate and nulls the pair together.
  The two normalizations are not redundant: the projection hides the stale pair
  from clients, only the boot sweep frees the number for the allocator.
- `remoteBranchState` answers `exists | missing | unknown` and only `missing`
  refuses the write. Failing open on a network timeout is a choice.
- Changing `base_branch` does not re-run install (`git/install.ts` skips a
  directory with `node_modules`) and does not delete `RUN_INSTRUCTIONS.md` (the
  cache is keyed by repository, not branch). Both are known costs.
- `200` from `PUT /issues/:id/repositories` means the rows are stored, not that
  the workspace is prepared.
- The devops summary stays silent about a dev server it did not own; when the
  port does not answer it says the entry «не участвовала в этом прогоне».
- Run instructions are a cache with three consumers (later steps, the human, the
  next DevOps run). It skips the agent on the preparation path only;
  `{{CACHED_INSTRUCTIONS}}` is passed when not cached and on the edit/manual path.
  **`DEV_SERVER.sh` is never part of the cache** — it lives on one clone's disk.
  When it is missing the step keeps `success` but names the missing script in
  `feedback`.
- The test account is per-repository and human-owned
  (`repositories.test_credentials`). Agents only read it, as `{{CREDENTIALS}}` in
  resolve (solo and staged), devops and test — never review, which runs nothing.
  Every receiving prompt forbids copying it into any artifact. The mock/verdict
  rules that govern its use live in `prompts/step-test.md`. Empty string clears
  to `NULL`.
- The tester's driving, inventory and stopping rules live in their prompts, not
  here: `prompts/browser-driving.md` (one scenario = one `agent-browser batch`,
  `AGENT_BROWSER_DEFAULT_TIMEOUT=10000`, a missing element after two attempts is a
  finding), `prompts/step-test.md` (inventory before authoring, covering spec
  first, acceptance-criteria coverage ends the step — `ATTEMPT_LIMIT` counts the
  engine's pipeline attempts, not the tester's).
- Prompts are read through an mtime-keyed cache (`prompts/loader.ts`), so a prompt
  edit lands on the next step without a backend restart.
- `PrTarget` carries `repoUrl` and the pr Targets block prints it: the backend
  matches `merge_requests` entries by `repository_url` (`pr-publish.ts`), so the
  prompt's "use the exact URL from the Targets block" is satisfiable only if the
  block emits one. `runner.ts` holds `workspace.repoUrl` to look the row up.
- **Read-only steps (`review`) must not execute anything, and the rule is a tool
  gate, not a prompt sentence** — a model trusts the tool it has over a sentence
  in a long prompt. `readOnlyStep` marks review, and `sessionArgs` loads
  `read-only-extension.ts`, which blocks on `tool_call`: package managers,
  runtimes, build/lint/test runners, containers, network fetches, mutating `git`,
  `sed -i`, `find -exec`, `ast_grep_replace`, and every browser-driving tool. The
  task manager is held tighter still: its spawn offers write-only tools (no bash,
  no git, no file reads), so there is nothing to gate.
- `codemode` is not a hole: a nested `tools.bash(...)` is a real `tool_call` with
  `parentToolCallId`, so the same handler blocks it.
- `write`/`edit` stay open — the narrative is the deliverable. Inspection stays
  open (`git status|diff|log|show|blame`, `cat|grep|sed -n|find|ls|wc|jq`) because
  the reviewer reads whole files.
- The ways around a first-word check are closed: running a file by path,
  redirection into anything but `/dev/null` or `/tmp`, and git config injection
  (`-c`, `--config-env`, `--exec-path`, `!`). Command substitution is judged by its
  inner command **and position**: inspection in argument or assignment position
  passes; command-head position stays blocked (it would reopen the first-word
  bypass), as do nesting and process substitution (`<(`, `>(`). Escaped `\$(…)` is
  a literal; an unclosed delimiter fails closed. Single-quoted text is stripped
  before the substitution test and both quote kinds before the redirect test.
  Segments split on `;` `|` `&&` `||` only **outside** quotes — splitting inside
  quotes turned `grep -E "a|b"` into a script named `b`. The prompt's inspector
  list is synced with the code; `xxd` is allowed by the code but not named in the
  prompt (not installed in this container).
- Static analysis is the one execution review keeps, resolved by **target**, not
  runner: `eslint`, `stylelint`, `prettier --check`, `biome check`, `dprint check`,
  `ruff`, `mypy`, `shellcheck`, `tsc --noEmit`. `--fix`/`--write`/`fmt` stay
  blocked; `--fix-dry-run` passes. `npm run <script>` is never accepted — a script
  name proves nothing about what it runs.
- A missing guard file is a refusal, not a warning: `sessionArgs` throws and the
  step fails visibly. A gate that degrades to a log line silently disappears.
- The standards half is `prompts/review-standards.md`: two axes, the repository's
  own rule files as the source, machine-enforced rules excluded, and the smell
  vocabulary capped at `minor` — `blockingFindings` sends the change back only on
  `critical`/`major`, so a standards campaign graded upwards buys rounds that
  teach nothing.
- Every step spawns with `--no-skills` plus one `--skill` per `STEP_SKILLS` entry
  (`pi/tool-policy.ts`). pi advertises every discovered skill in the system prompt
  of every session, including those that never open one. `skills: []` still emits
  `--no-skills`; `undefined` keeps discovery for runs outside the pipeline.
- Two rules keep the table honest: a skill a prompt names must be in that step's
  allowlist (`step-skills.test.ts`), and an allowlisted skill must have a routing
  trigger (`prompts/skill-routing.ts`, rendered before the step body,
  `skill-routing.test.ts`). pi's own descriptions are written for a human asking,
  so in a step the condition never matches.
- Pi has no `skill` tool, so `~/.pi/agent/extensions/skill-tool.ts` registers
  `skill({ id })` outside this repository. `skillAllowList` turns the step's paths
  into `PI_SKILL_ALLOW`, and the extension **enforces** it by blocking tool calls
  naming an off-list `…/skills/<id>/` — otherwise a step just reads the file.
- A rule is not a skill: `tdd` is allowlisted as the method **and** injected as
  `prompts/resolve-tdd.md` as the obligation, because a lazily-read skill is
  obeyed rarely and "tests are the spec" cannot be optional.
- A missing skill directory degrades a step; a missing guard refuses to spawn.
- The pi-lens rules live in `prompts/lens.md`, injected into the four code-reading
  steps (refine/resolve/review/test), not only in the skills: name →
  `symbol_search` → `read_symbol`; no name → `project_report` →
  `module_report`; callers → `lsp_navigation`; after multi-file edits →
  `lens_diagnostics` on the touched batch before the build. The skills stay
  allowlisted as parameter tables. Their directories are in the pi package, so
  `SKILL_PATHS` overrides the root.
- `codemode` is offered through the shared `capabilities.md` fragment, and the
  directive also rides in `STEP_SYSTEM_APPEND`/`DEVOPS_SYSTEM_APPEND` because
  shared fragments are appended *after* a long step body. Directive at the top,
  mechanics at the end — not the same text twice.
- Fragments come in three tiers and `withSharedFragments(prompt, step, extra,
  values)` appends `extra` first so shared rules stay last: `SHARED_FRAGMENTS`
  (every step and stage role), `STEP_FRAGMENTS` (`severity.md` for review/test,
  `review-standards.md` for review, `resolve-tdd.md` for resolve, `lens.md` for
  the four code-reading steps) and stage fragments (`stage-outcome.md`). A rule
  with two homes drifts.
- Jira uses API v2: v3 breaks on Server with 404.
- Bitbucket auth: Bearer for a PAT, Basic for an app password.
- Bitbucket Server 8.x PR comments come from `/pull-requests/{id}/activities`
  (`pr/bitbucket-server-mr.ts`): the activity is `action: "COMMENTED"` not
  `"COMMENT"`; the diff attachment is `commentAnchor` on the **activity**, not
  `anchors.line`; replies are nested in `comment.comments`. Each mistake has a
  silent failure mode — an empty review looks exactly like a clean one.
  `OPENED`/`RESCOPED`/`APPROVED`/`MERGED` in the same feed are PR history and stay
  out. The author is `comment.author.displayName`, else `author.name`.
- The Bitbucket **project** id and PR id are different numbers on the same wire.
  A number scraped from a `409 DuplicatePullRequest` body is used only after a
  `GET` confirms that PR exists.
- `?direction=OUTGOING&at=…&state=OPEN` answers `200` with an empty page on Server
  8 while the unfiltered list holds the PR. The Server lookup therefore lists
  `state=OPEN` and matches `fromRef.id` + `toRef.id` client-side. A failure to
  list stays non-fatal (`null` lets the caller try to create).
- An empty repository is a state, not an error: zero branches, `defaultBranch`
  `''`/`NULL`, and `/branches/default` answers `204` with an empty body — every
  remote branch read goes through `readJson`/`fetchBranchList`, which return
  `null` for empty or non-JSON bodies. A declared default branch is trusted only
  when the list is unavailable; a successfully read empty list wins.
- The write-access probe branch (`_pi_write_test_<ts>`) must not leak onto the
  server: its DELETE is checked (`resp.ok`) and retried once, a still-failing
  delete logs a `[repo-resolver]` warning naming host/project/repo/branch, and
  every `resolve()` with write access then runs `sweepWriteTestBranches` to
  delete leftovers from earlier crashes — best-effort, never failing the
  resolve. `backend/scripts/cleanup-write-test-branches.ts` (tsx) sweeps all
  distinct Bitbucket Server repos in `issue_repositories` once, for branches
  leaked before this rule existed.

## 10. Tooling notes & pipeline routing

- `bin/pw-browsers.sh <repo>` tries the repo's own Playwright first. A repo that
  pins none uses the image's own (`PATH`, `NODE_PATH`, `/opt/ms-playwright`). The
  substitution ban applies to a different version of the repo's own Playwright,
  not to a repo that has none.
- Retry `feedback` carries the failed step's `findings`, not only its `summary`
  (`previousAttemptFeedback`): the next resolve overwrites
  `.issue-step-result.json`, so without the list a later test round rebuilds what
  the engine already had.
- `{{VERIFICATION_MODE}}` is a function of the attempt number, so
  `MAX_PIPELINE_ATTEMPTS` never appears as a literal in markdown.
- `bin/embed-screenshots.mjs` is idempotent and exits 1 on surviving placeholders;
  the caller turns that into a warning, not a failure.
- `backend/vitest.config.ts` aliases `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-tui` and `typebox` to the global pi install
  (`/usr/local/lib/node_modules` in the container, `/opt/bun/install/global` on
  the host). `step-no-dialog` and `subagent-roster-gate` import the operator's pi
  extensions directly; those resolve `@earendil-works` through `pi/node_modules`,
  whose symlinks target the host bun store and dangle in the container. The
  alias loads the tests without editing the host-owned symlinks.
- `.markdownlint-cli2.jsonc` disables MD013/MD041/MD029/MD038 (markdown has no
  line-length limit; docs open with a comment banner; `devops.md` numbers list
  items to match its step headings; MD038 false-positives on clean adjacent code
  spans and its fix deletes prose spaces). pi-lens prefers the repo config over
  its bundled default; the remaining hygiene rules are kept and auto-fixed.
- **`blocked → needs_input` is refine's alone.** A `blocked` *result* means the
  agent finished, so there is no live session and no question to answer.
  `resolveStepReport` normalizes any other step's `blocked` to `failed`. When
  refine parks, `parkNeedsInput` emits a `question` event and answering resumes
  via `iteration-resume.ts`. The `question` tool is gated to interactive refine
  (`PI_SKILL_ALLOW`, never `PI_REFINE_AUTONOMOUS=1`).
- After refine the pipeline never waits for a human (`nextStepDecision`,
  `shared/src/workflow.ts`): budget exhaustion is terminal `iteration_failed`; a
  blocking `kind: 'plan'` finding routes to `replan`; a blocking `kind: 'decision'`
  finding is terminal. `FindingKind` lives in `shared/src/status.ts`, `defect` is
  the default and routes to resolve.
- A `replan` runs refine autonomously: `PI_REFINE_AUTONOMOUS=1`, `round` disabled,
  an `AUTONOMOUS RE-PLAN` block prepended. A replan consumes a pipeline attempt,
  it is not a new multiplier.
- The autonomy exemption is **interactive-refine-only**
  (`step !== refine || input.autonomous`), and `refineAutonomous` is sticky for
  the refine step (`if (step !== refine) refineAutonomous = false`) — otherwise a
  self-retry after a replan runs interactive again and asks the user.
- `pr` reuses the checked-out branch when it is already `feature/…`
  (`pr-publish.ts`) instead of deriving a new name. Resolve leaves the tree
  uncommitted and never switches branches, so no extra git call is needed.
- **A step's JSON is durable, so nothing is duplicated into the narrative.**
  `writeIterationReport` renders every step run of the iteration from the DB into
  `report-<n>.md`; the task manager surfaces the decisions in `report.md` from the
  step texts inlined into its prompt. The live `.issue-step-result.json` holds
  only the last step's verdict. `decisions`,
  `scenarios` and `findings` therefore live in the JSON alone, while the narrative
  carries reasoning and the provenance of measurements.

## 11. Step children (subagents)

- **One shared roster, one allow-list per step.** `writeChildRoster` renders every
  child once at backend startup into `<workspaceRoot>/.child-roster`; the step
  spawn passes `PI_SUBAGENT_ROSTER_DIR` plus `PI_SUBAGENT_ALLOW=stepChildAllow(step)`
  and `PI_SUBAGENT_SCOPE=user`. Child bodies are static; the per-step subset is an
  allow-list, not which files exist.
- **A generated roster must not be `project`-scoped.** pi treats `<cwd>/.pi/agents`
  as repo-controlled and untrusted, and `findNearestProjectAgentsDir` walks up to
  the filesystem root. A fresh task folder is untrusted, so the first delegation
  would raise `ctx.ui.confirm`; `confirm` is a dialog method our RPC forwards as a
  `question`, which only a human can answer. The roster dir loads as operator-owned
  (`source: 'user'`), so the gate cannot select it, and no ancestor directory is
  consulted.
- Child ids carry the `ir-` prefix (`childAgentId`) because the operator roster in
  `pi/agents/` already has its own `viewer` and `worker` with different bodies.
  Every name a prompt or a notice prints must be the prefixed id.
- **Lyric in `prompts/`, policy in code.** A child's body is
  `prompts/child-<name>.md` plus `prompts/child-return-rules.md`;
  `child-agents.ts` keeps only name, routing description, `tools`/`excludeTools`
  and the step mapping. The toolset must not move into markdown — it is the same
  policy `readOnlyStep` enforces.
- **Frontmatter scalars are quoted.** `renderChild` emits `JSON.stringify` for
  `description`, `tools` and `excludeTools`: a description containing a colon is
  invalid YAML as a plain scalar, and `parseFrontmatter` throws out of
  `discoverAgents` — the whole roster becomes unusable, not just that child. The
  guard renders the real roster and discovers it through the real parser.
- `renderChild` composes frontmatter from policy and body from the prompt file,
  writing only when content differs. `readPromptAsync` exists because synchronous
  I/O on the spawn path blocks the event loop and reddens timing-sensitive tests.
- **The roster is replaced, not accumulated.** `writeChildRoster` deletes every
  `.md` it does not own, so a retired child cannot linger. It writes only when
  content differs, and it is the only writer — concurrent steps share one
  immutable directory and cannot race.
- Roster: `ir-viewer` everywhere; `ir-recon` for refine/pr/report; `ir-worker` for
  resolve/test/devops; `ir-standards` and `ir-spec` for review.
- **A child does not inherit the parent's guards** — extensions are passed to the
  step process only. Tool policy is the child's only enforcement, so
  `READ_ONLY_CHILD_EXCLUDES` must remove everything the guard would block: `bash`,
  `powershell`, `write`, `edit`, `ast_grep_replace`, `agent-browser`,
  `mcp__chrome_devtools__*`, `memory_write`/`memory_forget`/`memory_restore`,
  `scratchpad`, and `pi_lens_activate_tools` (it can activate `ast_grep_replace`).
- `tools: +grep,+find,+ls` is additive on purpose: plain names replace the whole
  selection and would drop pi-lens.
- **`--no-extensions` takes `codemode` and `skill` with it.** It disables pi's
  built-in extensions, `builtin:codemode` among them, and
  `defaultTools: ["+codemode"]` does not bring them back. Neither the step spawn
  (`sessionArgs`) nor the subagent extension passes the flag; the only live use is
  `models-probe.ts`, which needs no tools. A spawn that ever wants discovery off
  must pass `-e builtin:codemode` alongside, or its agent is told to prefer a tool
  it does not have. `pi-spawn-isolation.test.ts` pins the step half.
- **A stale file can no longer widen a step.** The allow-list is the gate: a step
  calls only the names it was given, whatever lies on disk.
- `PI_SUBAGENT_SCOPE` and `PI_SUBAGENT_ALLOW` are ceilings, not defaults
  (`env ?? params.agentScope ?? 'user'`), so a step cannot widen its own roster.
  `stepAgentEnv` sets the allow-list to `''` when a caller passes none —
  fail-closed, and it never inherits a foreign `PI_SUBAGENT_ROSTER_DIR`.
- Child concurrency is divided, not fixed:
  `childConcurrencyFor(executors) = max(1, floor(4 / executors))`
  (`pi/child-concurrency.ts`) → `PiRunOptions.childConcurrency` →
  `PI_SUBAGENT_MAX_CONCURRENCY`. A parent blocked in a tool call generates
  nothing, so peak streams are executors × cap. Only a stage's workers run
  concurrently (`runWorkersParallel` passes `jobs.length`); every lone spawn gets
  the full four. `worker_count` is a ceiling on executors, not on streams.
- Host and container workspace paths are both `/workspaces/<issueId>`, so writing
  to `workspaceHostDir` is correct for either transport. `stepAgentEnv` covers the
  local transport only — the docker branch passes env with explicit `-e`, so
  every variable set there must be listed there too. The roster path is derived
  from `dirname(cwd)`, which is already transport-correct.
- The guard test imports the real extension (`pi/extensions/subagent/agents.ts`)
  and executes discovery: a roster agent must come back `user`-owned, an
  allow-list must hide everything else, and a repo-controlled agent must stay
  `project`-owned. Asserting the env value alone misses the confirmation gate.
  `bash pi/extensions/subagent/link-pi-deps.sh` makes the extension's bare imports
  resolvable outside pi's own process.
- **Step agents and their children have no long-term memory** (`tool-policy.ts`,
  `child-agents.ts`). `stepExcludeTools()` excludes `memory_*` in addition to
  `room_*`; every child roster carries `memory_*` too, so a step cannot delegate
  the memory read to a child and re-import stale rules. The damage is the
  *content* a `memory_search` returns: agent-authored "rules" out of the shared
  store re-enter the next refine as if they were user orders, and workers
  `memory_write` their own decisions back. Per-task state already lives in
  workspace files (`plan.md`, `.issue-stage-*.json`, the repo's own `AGENTS.md`),
  versioned and reviewed in the MR; the shared memory is a second, unreviewed
  copy that drifts. Interactive sessions keep memory; the pipeline does not read
  or write it. The exclusion stays even though `memory_search` is unavailable in
  the current image (qmd removed): the store tools still write, and a later image
  may restore search. The subagent extension's generic `CHILD_EXCLUDED_TOOLS` is
  left alone; the pipeline roster owns this policy.

### Delegation and the two review axes

- `prompts/delegation.md` is shared, carries `{{CHILD_ROSTER}}`, and
  `withSharedFragments` takes the step as a **required** argument:
  `renderPlaceholders` leaves an unknown placeholder verbatim, so an optional
  argument would send a literal `{{CHILD_ROSTER}}` to a model.
- A step must write its deliverable file; a child's text answer *is* its result.
  `STEP_SYSTEM_APPEND` states both halves.
- `verificationModeBlock` takes an `execution` flag; review passes `false` and
  hands runtime verification to the test step instead of being told to run a
  build it cannot run.
- The two review axes run as the `ir-spec` and `ir-standards` children in fresh
  contexts, briefed with the baseline and exceptions pasted verbatim because a
  child cannot read the parent prompt. A review runs alone, so it gets the full
  child cap and the axes run simultaneously.
- Merging is concatenation and deduplication, never a re-ranking that drops what
  one child raised. If children are unavailable the reviewer answers both itself
  and records that the axes were not isolated.
- A shared fragment must not point at its own position ("the block above"), which
  is false under a different composition and meaningless in a child brief.

### The verdict is a terminating tool call

- `step_result` owns `.issue-step-result.json`: it validates `status`/`summary` at
  the boundary, writes the file at the working-folder root, and returns
  `terminate: true`. No path argument, so the verdict cannot land inside a clone.
- **The file stays the contract.** `parseStepReport`, the outcome machine, retry
  budgets and `step_outputs.report` are untouched. The schema declares `status` as
  the three-verdict enum and leaves other fields tolerant, because the parser
  already degrades them with malformed flags.
- `terminate` takes effect only when every finalized result in the batch is
  terminating, so the prompt asks for `step_result` alone as the last action, and
  the narrative must be written **before** it.
- Dropping the follow-up turn costs nothing the engine waits for: it finishes on
  `agent_settled`, which fires unconditionally.
- The prompt contract must stay readable by a spawn that has no such tool:
  prompts hot-reload by mtime while `--extension` is fixed at spawn, so an
  unconditional "call the tool" would reach an agent that cannot.

### Images never enter a step's context

- `image-guard-extension.ts` hooks `tool_result` and replaces every image block
  with a notice naming the file. Loaded into every step; a missing file is fatal
  to the spawn. The notice routes a **closed** visual question (yes/no or
  single-choice: blank/error page? element visible?) to codemode
  `models.classify` with the `decision-model` classifier and the image, and an
  **open-ended** description to the `ir-viewer` child. Classifying inline costs
  ~110 ms instead of a full vision-child turn; the viewer stays the fallback.
- `tool_result`, not `before_provider_request`: stripping on the wire leaves the
  image in history and re-sends it every turn. `event.input` carries the tool's
  arguments, so the notice names the real path.
- The built-in `images.blockImages` cannot do this: no CLI flag, no env, its only
  setter is interactive, and turning it on globally would blind `viewer` itself.
- Children never load engine extensions, so `viewer` reads images normally. That
  asymmetry is the whole mechanism.
- Extension path resolution is **memoized**: `existsSync` per spawn put blocking
  I/O on the hot path and reddened timing-sensitive tests.

### Child models are configurable; the roster stays static

- The `default_step_models` settings row gains `childModels`/`childThinkingLevels`
  maps keyed by the five child names (`viewer`, `recon`, `worker`, `standards`,
  `spec`), edited in Settings «Модели детей по умолчанию». Names and roles live in
  `shared` (`CHILD_AGENT_NAMES`, `childRequiresVision`); `ModelDescriptor.input`
  and `modelHasVision` expose the vision flag through `GET /models` (mapped in all
  three catalog paths: pi-config, probe RPC, flat `MODELS_JSON`).
- **Vision is validated at settings time, not at spawn.** `PUT /settings/step-models`
  rejects (400) a vision-required role (`viewer`) pointed at a text-only or
  absent-from-catalog model. An empty catalog skips the check (graceful). This is
  the capability gate relocated to the settings layer; no runtime extension gate.
- `writeChildRoster` renders `model:`/`thinking:` frontmatter from the settings,
  **catalog-gated**: a configured model absent from the local catalog is omitted,
  so the child inherits the caller's model (the portability safety net across
  provider1/yadro/this-mac). Unset = inherit. The roster is re-rendered on PUT
  (best-effort — a rewrite failure never fails the save) and at startup; the
  extension re-reads it per dispatch, so changes reach later children without a
  parent restart. The static-roster decision (one global operator-owned dir) holds.
- **Thinking coupling**: the vendored subagent extension gained a `thinking:`
  frontmatter field. A child that pins its own `model:` loses the parent's thinking
  unless `thinking:` is also set (`inheritsDispatchConfig = !agent.model`); the
  settings UI pairs model+thinking like the step selectors.

### The classifier verifies changeClass advisory-first

- `decision-model` (`type: classifier`, `api: typesafe-system-one`) is codemode-only;
  the backend has no pi-ai dependency, so `models/classifier.ts` calls
  `POST {baseUrl}/systemone` directly (a `choice` question = `instructions` +
  `criteria`, provider `baseUrl`/`apiKey` read from `models.json`). Graceful
  degradation everywhere: no classifier target, non-ok response, or fetch throw →
  `null`, and the caller keeps its current behaviour.
- `verifyResolveChangeClass` (`iteration/change-class-verify.ts`) classifies the
  `git.changeDigest` state against resolve's self-reported `changeClass`. A
  high-confidence (≥0.8) mismatch emits an SSE `notice` warning + a step-run event;
  it is **advisory only** and never overrides `changeClassSkips` (the reported class
  stays ground truth for skipping). Hooked in the runner's resolve-success block.
  The classifier is a second opinion at the trust boundary, not a replacement for
  the deterministic skip contract.

### Killing a step kills its children

- The local spawn uses `detached: true`, making the step a group leader, and
  `killProcessTree` signals `-pid` on finish, abort and timeout.
- **Children must not be detached**, so they stay in the step's group. A
  `SIGKILL` runs no shutdown handler, so `session_shutdown` alone would orphan
  them.
- The group signal is safe for docker without a special case: a non-detached child
  inherits the backend's group, no group has its pid as PGID, `process.kill(-pid)`
  fails with ESRCH and the helper falls back to the single process.
- Known limitation: for docker the local process is the `docker exec` client, so
  killing it does not reach processes inside the container. The per-task
  container is disposable, which is the cleanup that applies there.

### Delegated usage and deliverable timing

- `nestedToolUsageOf` (`frontend/src/views/tasks-list/live-streams.ts`) reads
  the pi-native `tool_execution_end` result: absent, valid and malformed must
  stay distinguishable — a malformed count is tracked separately, never folded
  into zero, and the card shows it beside the spend.
- Batching is taught as a shape, not a preference: `capabilities.md` carries a
  `Promise.allSettled` example, chains `await` only where the next call needs the
  previous answer, and names the single-call script as the anti-pattern.
  Independent calls belong in one turn even without `codemode`.
- **A deliverable is written once, at the end.** A narrative is a hand-off, not a
  work log; compose it after the work is finished and do not return to revise it.
  The rule lives in `output-core.md`, so every step inherits one wording. The
  manager's single composition pass is that write — there is no second pass over
  a file it already produced.
- **A scratch file is written once.** Revising it pass after pass means a
  deliverable is being authored in the wrong place; no intermediate file may carry
  a deliverable's text.
- **Evidence is reused when it carries provenance.** A measurement states how it
  was taken, against what (real system or mock) and on which artifact. A
  downstream step reuses such a fact and cites its step and iteration, and
  re-measures only when a point is missing, the artifact changed, or the code
  contradicts it. `review` and `test` are exempt: independent verification is
  their axis.
- **The MR description is a file, not a JSON string.** `pr` writes
  `iterations/<n>/mr-description.md`, or `mr-description-<repo>.md` per repository,
  and `mrDescriptionFromFile` (`pr-publish.ts`) reads it. The shared file is
  honoured only when exactly one repository is published, so one text cannot leak
  into several MRs. JSON `description` stays a fallback for a run that wrote no
  file.

## 12. Devops source audit and container kill guards

The devops step may write its own products (`RUN_INSTRUCTIONS.md`,
`.dev-server.pid`, the port registry) but must leave tracked sources untouched.
Children inherit settings-scope extensions but not the step's CLI guards, so a
call-time path whitelist for them would need a settings-scope extension; the
post-step audit is the cheap gate that needs neither. `recordStepCompletion`
therefore audits after a successful devops step: `GitService.trackedChanges`
(`status --porcelain=v1 -uno`) per repo workspace; any tracked file fails the step
with a notice naming repo and files, and the persisted report becomes `fail`.
Untracked products are not violations.

The shared-container kill bans (`pkill`, `killall`, `fuser -k`) are enforced by
PATH shims in `bin/guards/`: `stepAgentEnv` prepends that directory to PATH, so
the parent step and every child it spawns resolve the wrappers instead of the
system binaries. `pkill`/`killall` always refuse; `fuser` refuses only with `-k`
and otherwise execs the real binary. `kill` is untouched: it requires a pid by
nature, and the prose ban is on signals without a pid file. A post-hoc audit
cannot revive a killed port, hence prevention rather than detection.

## 13. Per-role output contract

The contract is split by role. `output-core.md` holds the `step_result` call, the
write-once rule, the JSON example, `status` and the `changeClass` set — the single
definition of `none`/`docs`/`code`, which `resolve-tdd.md` and `step-refine.md`
point at instead of restating; `output-narrative.md`,
`output-findings.md`, `output-decisions.md`, `output-reuse.md`,
`output-publishing.md` and `output-artifact-style.md` are appended per role by
`CONTRACT_EXTRAS` (`workflow/prompts/fragments.ts`):

- refine: narrative + decisions;
- resolve: everything;
- review/test: narrative + findings + reuse + publishing;
- pr: narrative + decisions + reuse + publishing;
- report: core + artifact style only (its body points at the contract for the
  no-model-name rule);
- devops: no contract at all (`devops.ts` calls `withSharedFragments` without
  `outputContract`) — its deliverable is `RUN_INSTRUCTIONS.md`, not the step JSON.

`severity.md` is a fragment of review and test only; resolve gets
`output-findings.md` without it, so that file's blocking-level sentence is
resolve's only source for the severity routing.

`readPrompt` re-reads a file whose mtime or size changed, so a running backend
picks up prompt edits at the next step launch while still executing its
launch-time code. Shrinking a prompt file in place therefore hands every live
step the truncated text: a split must land in new file names, and the old file
stays whole until the process that reads it is restarted.

`CODEMODE_DIRECTIVE` requires shaping the script's output (filter, count, list
paths) instead of returning a dump: a result over the cap is truncated with its
full log in a temp file, and the truncation must not be read as the answer.

`outputContract` emits the only contract header, with the absolute result path
when the working folder is known; `output-core.md` carries no header of its own.

## 14. Prompt hygiene: one home, steps before reference

- **One home per rule.** write-once, `blocked` is refine's alone, the three
  provenance points, no-model-name and the severity ladder live in the contract
  fragments; a step body keeps only its own addition and points at the section.
- **The axis block is role-scoped.** `step-scope.md` carries the filing rule
  (whoever can prove a defect files it); the role line at the top of each body
  carries the axis. A list of all seven steps in every prompt is reference a
  stage worker never uses.
- **Reference follows the steps.** The `report.json` schema sits after the
  steps and the self-check, with a pointer where it was. The devops
  micro-frontend recipes (shape signals, compose translation, non-root nginx,
  the no-nginx fallback, the shell/upstream/static script variants, the proxy
  config) left the always-injected body for the on-demand `devops-recipes`
  skill; `prompts/devops.md` keeps the universal rules — the entry-repo port
  contract as the single owning section, the docker-in-docker ban, the
  standalone variant — and names the skill where a step needs a recipe.
- **Missing credentials is a `fail`, not `blocked`.** The contract reserves
  `blocked` for refine; the credentials block and `step-test.md` say `fail` with a
  `critical` finding naming the missing login.
- **Empty placeholders do not leave dangling labels.** The devops tag/repo
  instruction placeholders stand on their own lines: the substitution renders a
  section when there is text and nothing when there is not.
- **Children have parity.** `ir-recon` carries the same budget as the two review
  axes; the code-cite rule lives in each code child's body, so the shared return
  footer does not hand the image reader a line about `file:line`.
- **The `pr` skill is inlined once**, and the prompt says calling `skill("pr")`
  again only repeats it.
- **Negations are phrased positively where a guard already holds.** The tester
  drives the page with semantic commands, one batch per scenario; the worker
  signals only its own pid-file process group, and pattern kills are blocked on
  `PATH`. The anti-pattern recipe is not spelled out in the prompt that forbids it.

## 15. Driving a page: two regimes, one fragment

The boundary between local work and the internet is the address the tool points
at, and it lives in `GLOBAL_AGENTS.md` § Internet & browser tools — local
(`localhost`, `127.0.0.1`, `::1`, `host.docker.internal`, `*.localhost`) is the
app under development, driven for throughput with any batches and own scripts;
every other target keeps the one-call-per-message pacing and MCP-first
precedence. An app that reaches an external API through itself stays local. The
prompts point at that section and never restate the pacing numbers.

`prompts/browser-driving.md` is the single home for the driving rules: one
scenario is one `bash` call (`agent-browser batch`), 10 s per action, semantic
locators need no prior snapshot, `eval` is one assertion, the Playwright
fallbacks, and never adding a browser dependency to the repository. It reaches
the roles that have browser tools — test, resolve (single and every staged
role) — and the children whose own tool selection allows a browser
(`childDrivesBrowser` in `backend/src/pi/child-agents.ts`, today `ir-worker`
alone; the read-only axes and the viewer are excluded by their own
`excludeTools`, not by name). `browser-driving-brief.md` is the shorter variant
for resolve and its staged roles; the full fragment stays with test and
the browser-capable children. Devops itself gets no driving fragment — its
probe axis is curl, and its `ir-worker` child reaches the full fragment through
`childDrivesBrowser`.

Authorship is not banned. The tester inventories what already verifies the area
and reuses it; its own script is legal for a gap it NAMES — what the semantic
commands cannot express, such as a virtual WebAuthn authenticator with PRF
(`agent-browser` has no WebAuthn command). What stays forbidden is the form, not
the author: a loop of raw-JS actions, one per turn. The fix budget follows the
same split: an optional probe gets ONE attempt, a harness that is the only way to
verify a named acceptance criterion gets THREE, and after that the step reports
what stays unverified. No mechanical guard backs this — a PATH shim against own
scripts would contradict the allowance.

The tester's body keeps the inventory, the mock/credentials rule and the stopping
conditions and points at the fragment for the driving itself.

## 16. Tool ladder, verification scope, return shape — where each rule lives

These rules are settled; their homes are elsewhere. This section is the map, not
a second copy.

- **The principle is global, the ladder is container-wide.** `GLOBAL_AGENTS.md`
  → *Tools & execution* carries the abstract rule (the tool that owns the job
  before its shell equivalent). The concrete ladder — typecheck, then lint with
  autofix on the files you touched, then the tests covering those files — lives in
  `CONTAINER_AGENTS.md`, which the image copies to `/home/agent/AGENTS.md`. pi
  loads context files from the working directory and every parent, and no spawn
  passes `--no-context-files`, so every agent in the container receives it: steps,
  their children, and the human's own session — but never the host. Durability is
  the chain: git-tracked source, `COPY` in the Dockerfile, and a `docker cp`
  overlay in both `spawn-pi-agent.sh` and `attach.sh`, so an edit reaches a reused
  container without a rebuild. The full toolchain snapshot stays in the
  `container-environment` skill; the Dockerfile is authoritative.
- **Verification is scoped; the full suite belongs to `test`.** Every resolve role
  names the ladder, the scoped selection (named files or the runner's related-test
  mode), and whose the full suite is — one shared ladder constant in
  `prompts/downstream.ts`, framed per role and rendered from the pipeline topology
  (§17); the stage bodies defer suite ownership to that block. The single-mode body
  carries a completion criterion tied to the brief and the TDD rule.
- **A child's return is an index, not a second copy.** One line per item
  (`file:line` — verdict — a quote ≤200 chars), no prose sections, and a 6 000
  ceiling for `ir-worker` (`prompts/child-worker.md`, `child-return-rules.md`).
- **The lenses are a trigger, and the cold cache is stated.** A cold index answers
  `available: false` and starts a background build; `prompts/lens.md` says to retry
  once, and devops warms the index with one `project_report` as its last action
  before the steps that navigate.
- **Review's substitution ban is classified by inner command and position** — the
  invariant lives in §9 (`read-only-extension.ts`); the prompt's inspector list is
  synced with the code.
- **DevOps failures are bounded and visible.** Two fix-and-recheck rounds, then
  the exact error in `## Notes` and an explicit "not running" report
  (`prompts/devops.md`); the task page shows that state where the port would be.
  Empty `{{REPOS_NAMES}}` / `{{REPOS_REQUIRE_DEV_SERVER}}` render as `(none)`.
- **`bash` has no default timeout** (pi's tool schema) and its output streams into
  the stall watchdog, so a long suite runs in the foreground with a progress
  reporter (`prompts/capabilities.md`); background plus `sleep N; tail` is for a
  process that must outlive the call.
- **The output contract comes last.** `buildStepPrompt` orders body → fragments →
  contract, so a step's method never lands after the JSON schema it must satisfy.

## 17. Publishing belongs to the engine

- `issue_repositories.branch_name` is one column with two jobs — the checkout
  branch and the MR base (`issue-repositories.repo.ts` maps it to `base_branch`);
  `prepare.ts` sets `workspace.branch = baseBranch`, so the two are equal by
  construction.
- **No separate target-branch column.** The publish target is read from the MR
  already open for the head (`findOpenMr` with `baseBranch` omitted; the result
  carries `baseBranch`), falling back to `repositories.default_branch`. A stored
  target duplicates what the tracker knows and goes stale when a human retargets
  the MR.
- **The engine publishes into the task branch.** `feature/<slug>-<suffix>` is
  generated only when the task branch IS the target. Squash against
  `origin/<target>`. `prTargets.baseBranch` — the `<base>` the pr step diffs
  against — is that same target, so the description matches the MR's diff
  (`pr-publish.ts`).
- **Only push is forbidden, and mechanically.** `push-guard-extension.ts` blocks
  `git push` for every step spawn (`sessionArgs`, fail-closed like the other
  guards) and every subagent child (`PI_PUSH_GUARD_PATH` → `--extension`). Commit,
  tag, builds, tests, MR calls and fetch stay allowed. The guard reuses
  `segments()`/`commandOf()` from the read-only guard and additionally walks
  `$(…)`, backticks, `sh -c`, `xargs` and `eval`. The substitution walk is
  quote-aware: `$(…)` and backticks inside DOUBLE quotes are shell-active and
  inspected, single-quoted text stays literal, and escaped ``\$`` / `` \` `` stay
  literal.
  A push inside a script file is out
  of reach of a `tool_call` hook: there the plan gate and the role text are the
  layers.
- **The role outranks the brief.** `refinedPlanBlock` carries the precedence rule
  with the brief itself, so every step and every stage worker reads it next to the
  brief; a conflict goes to `findings`, not into action.
- **The refine gate rejects engine-owned orders.** `engineOwnedPlanProblem`
  (`plan-brief.ts`) scans the brief line by line under its heading: a
  push/publish/MR order attributed to a step becomes a `planProblem`, spending
  refine's self-retry budget exactly like a malformed execution plan.
  Engine-attributed and negated mentions pass.
- **Verification depth follows the topology, not the brief.** With a `test` step
  enabled, resolve and its workers verify only what they touched — typecheck,
  lint with autofix, related tests; no full suite, no verification build, no
  browser pass. Without `test`, the full suite runs once at the final gate — the
  single implementer or the final lead; a stage worker verifies only its sub-task
  and feeds that gate. `prompts/downstream.ts` renders this from `pipeline_steps`;
  refine is told that a criterion demanding the full suite of resolve is a plan
  defect.
