# Design notes — invariants the code cannot express

Comments are banned in this repository, so the knowledge that cannot be derived
from a function lives here: ordering rules, protocol quirks, race guards, failure
semantics. Read the section you are about to change. Add a rule here when a future
reader could break it without noticing.

One invariant per bullet, with the code that owns it. Discovery stories,
measurements and rejected alternatives are deliberately not kept — they are in the
commit messages (`git log -S'<symbol>'`).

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
- Stage outcomes survive a restart only inside one iteration and one plan:
  `workflow/stage-run.ts` writes `.issue-stage-manifest.json` (iterationId +
  plan-shape signature) and deletes every `.issue-stage-*.json` when it disagrees.
  Resume decisions live in that module only.
- The report agent is spawned fire-and-forget after a terminal status and must
  never take the iteration down (`workflow/report-spawn.ts`).
- Starting an iteration has exactly one implementation:
  `workflow/start-iteration.ts`. Issue create, issue start, repeat and the queue
  all call it; a hand-rolled fourth copy is how the call sites drifted apart.
- **Per-step default models and thinking live in the DB, not in git**
  (`workflow/step-model-defaults.ts`). The stored defaults are the
  `default_step_models` row of the `settings` table — a `{ stepModels, stepThinkingLevels }` JSON
  written through `GET/PUT /settings/step-models` and the Settings UI; a legacy
  bare `StepModels` JSON still reads, with an empty thinking map. Model ids are
  full `provider/id` strings exactly as the local catalog lists them: matching
  is exact full-id equality, with no bare-id or suffix fallback. An empty or
  absent stored map is exactly the pre-feature behaviour. `createNextIteration`
  merges issue-level then iteration-level `step_models` (explicit always wins
  and is never validated), then fills a stored value only when its full id
  exists in the model catalog (`deps.modelSource`); an absent id is omitted so
  the runner's `step_models[step] ?? model` fallback chain applies unchanged.
  Thinking merges the same way — explicit issue-level then iteration-level
  `step_thinking_levels` win — but needs no catalog check: a stored thinking
  value is kept only when the step's model made it into the merged map, and is
  dropped when that model was omitted. The merged maps are stored on the
  iteration row, so repeats and resumes inherit them; a missing or failing
  catalog never throws and never blocks creation, and corrupt stored defaults
  read as empty. Running iterations and their rows are never rewritten. The
  Settings section is plain per-step model and thinking selects plus Save —
  there is no built-in preset. The new-task form pre-fills its step model and
  thinking selects from the saved defaults, and user edits win. UI thinking
  options mirror pi's TUI: `thinkingLevelsFor` returns the full `ThinkingLevel`
  list for every model and the chosen level survives model switches — a model's
  `thinkingLevelMap` only translates the level at request time.
- **Boot recovery owns interrupted iterations; reconcile clears only what cannot
  run.** Server boot calls `reconcileInterruptedRuns(db, { leaveOrphanedIterations: true })`,
  which leaves `running`/`preparing` iterations and their `running`/`pending`
  step_runs for `resumeOrphanedIterations` (called right after
  `resumePendingIterations`, void + catch). At boot no engine is alive, so every
  such row is an orphan — except iterations `startNextPendingIteration` started in
  this process, which it records and recovery skips; without that guard the
  freshly started pending iteration would be recovered a second time. Per orphan:
  an interrupted step_run is marked failed with feedback `process restarted` and
  the iteration resumes from that step; when every step_run is terminal, a last
  success advances through shared `nextStepDecision` (the `advanceFrom` path) over
  the canonical pipeline — an exhausted pipeline marks the iteration `completed`
  instead of resuming, any other last step resumes from itself, and a preparing
  iteration with no step_runs resumes from the first step. Attempt numbers seed
  from the DB (`initialAttempts`), so a retry never collides with
  `step_runs UNIQUE(iteration_id, step, attempt)`, and wave resume skips
  already-passed workers. Terminal iterations are never touched, so a second boot
  with nothing orphaned does nothing. Standalone issue-level report re-runs are
  the one thing terminal iterations still owe: `resumeOrphanedReportRuns`
  (`workflow/report-recovery.ts`, called right after `resumeOrphanedIterations`)
  finds `report` step_runs left `running`/`pending` — or already flipped to
  failed with reconcile's `interrupted by server restart` feedback — whose issue
  has only terminal iterations, marks them failed with `process restarted` and
  relaunches through the same `runReportAgent` entrypoint as
  `POST /issues/:id/report`, skipping issues with an active report run; rewriting
  the feedback is what keeps a second boot idempotent. The default reconcile mode (no option) still
  flips interrupted runs to failed — that is the e2e/test-harness contract.
  `POST /iterations/:id/resume` validates synchronously (400/409) and then launches
  fire-and-forget: awaiting the whole run made the HTTP call hang until the
  iteration ended.
- A pr publish failure must fail the iteration: `recordStepCompletion`
  (`iteration/step-completion.ts`) returns the final `StepRunStatus` — `failed`
  when `publishPrResult` reports errors even if the agent itself succeeded —
  and `step-cycle.ts` hands that returned status to the runner, because
  deciding the transition from the pre-publish status let an iteration end
  `completed` with a failed pr step and no MR after a transient push failure.
  `POST /iterations/:id/resume` (and `resumeFailedIteration`) additionally
  accepts a `completed` iteration whose latest step_run of the requested
  `fromStep` is `failed` (`latestStepRunFailed`), so that publish can be retried
  without redoing the pipeline; a completed iteration whose requested step
  succeeded still gets 409.
- Statuses are frozen objects in `shared/src/status.ts`, never bare literals.
  Three coexist and are easy to mix: `TaskStatus`, `StepRunStatus`,
  `StepReportStatus`. `StepRunOutcome` (`shared/src/step-result.ts`) is the only
  place mapping evidence to a status, and `aborted` outranks everything in it.
- The literal ban is machine-checked by `closed-set-literals`
  (`eslint.config.mjs`), which collects every frozen declaration in `shared/src`.
  Declaring a member turns untouched code in another wave red — that is the
  derived set expanding, and the fix belongs to the owner of the comparing file.
  A per-package "eslint clean" proves nothing: run
  `npx eslint backend/src frontend/src shared/src`, plus the HEAD version of any
  file whose domain you extended. Every waiver in `CLOSED_SET_EXCEPTIONS` carries
  its reason.
- **A blocker is a `major`/`critical` finding; a cycle ends when none is left.**
  `blockingFindings` (`shared/src/step-result.ts`): `fail` with only
  `minor`/`low`/`info` advances like a pass, and severity never overrides a `pass`.
  The safe side is explicit — `fail` with no findings, an unreadable severity and a
  `findingsMalformed` report are all blocking. `MAX_PIPELINE_ATTEMPTS` is the last
  line, not the only exit.
- **`review` proves from `file:line`, `test` proves from a reproduction.** Neither
  fills the other's role (`prompts/step-scope.md`, appended to every step prompt).
  A defect filed by both costs two development cycles.

## 3. pi processes and sessions

- `--session-id` **resumes** an existing session. Every report attempt uses
  `reportPiSessionId(runId, stepRunId)` so a retry never starts from the previous
  attempt's near-full context. The control/SSE address stays
  `SessionAddress.forIssueRun(id, 'report')` — two different ids, never conflated.
- Session addresses are dot-separated (`run.<stepRunId>.s2.w1`), never slashes
  (`shared/src/session-address.ts`).
- Sessions root: `PI_SESSION_DIR` or `<PI_CODING_AGENT_DIR>/sessions`
  (`pi/session-paths.ts`). Every step passes `--session-dir`, so the root only
  decides where the archive looks. Pi also reads `PI_CODING_AGENT_SESSION_DIR`,
  which nothing here sets — if it enters the image, this function must follow.
- Rooms are removed entirely: the `pi-agents-talk-to-each-other` package is gone
  from the image and no spawn sets `PI_AGENT_ROOM`. `stepAgentEnv` still strips an
  inherited one, so a reinstalled package cannot auto-join a worker.
- Tool policy is deny-by-default (`pi/tool-policy.ts`): an allowlist replaces the
  whole selection, so a forgotten entry is a lost capability. **An allowlist does
  not remove MCP tools** — `--tools` keeps every MCP tool unless an entry starts
  with `mcp__`. MCP stays on for every step by decision. A read-only step is
  therefore held by the guard's name patterns, not by the spawn: pi names an MCP
  tool `mcp__<server>__<tool>` with every non-alphanumeric character replaced by
  `_`, so a new mutating MCP server needs a pattern in `read-only-extension.ts`.
- `room_*` is never offered to a step agent, in **every** topology.
  `stepExcludeTools()` is the one policy and every engine spawn passes it as
  `excludeTools` — single steps, staged workers/coordinators/final lead, devops,
  report, retro. A spawn that builds its own options object must carry it. The
  exclusion is defense-in-depth now that the package itself is gone.
- `sessionArgs` passes `--no-approve`. RPC has no trust prompt, so without it an
  unattended step follows the saved trust decision and loads *that repository's*
  `.pi/extensions`, `.pi/settings.json` and `.pi/mcp.json` ahead of our guard.
- `--no-approve` makes pi-lens see the project as untrusted, which refuses every
  catalog LSP spawn — the old permanent "LSP Inactive". The image's global
  `~/.pi-lens/config.json` carries `lsp.serverOverrides` pointing at image-owned
  binaries (typescript-language-server + a store-pinned tsserver, gopls,
  bash/json/html/css, opengrep/typos/marksman). A user-tier override sets
  `trustAllowed`, so LSP spawns under `--no-approve` while repo-tier pi-lens config
  stays refused. ast-grep needs no override: its in-process napi runner works
  untrusted and keeps the project-aware baseline rules an LSP override would drop.
- The model probe is the one spawn that turns MCP off (`PROBE_ARGS`,
  `pi/models-probe.ts`), with `--no-approve` and `--no-extensions`.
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
- A summarization retry is two events, both `retry_start`:
  `summarization_retry_scheduled` (attempt/maxAttempts/delayMs) and
  `summarization_retry_attempt_start` (source + compaction reason). The closed sets
  are `SummarizationRetrySource` and `CompactionReason` (`shared/src/status.ts`).
  Unknown values narrow to `null` rather than passing through, in `isSessionEvent`
  (`narrowWireOrigin`, `frontend/src/api/sse/guards.ts`) — the one choke point
  every ingest funnel shares, and the one guard that writes (idempotent,
  null-only). `analyzeEvents` folds an origin-only retry into the open one.
- Abort closes the session, then produces an `aborted` result. Every run must
  terminate: a crashed or hung pi must never leave a step `running` forever.
- A step's status comes from evidence, never silence (`stepRunOutcome`). Two
  absences are failures: the model never answered, and no **fresh**
  `.issue-step-result.json`. Only the report agent may set
  `requiresStepReport: false`. `aborted` outranks every other signal.
- `modelReplied` means "some evidence the model answered": `sawAssistantReply`
  **or** `stats.assistantMessages > 0`. `undefined` is unknown, never silence
  (`pi/rpc-session.ts`).
- `answer_model` names the model and effort that actually answered
  (`responseModel`, `providerThinkingLevel` from `message_end`), emitted on change
  only — otherwise a virtual model resolving elsewhere looks like the request.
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
- `step_outputs` holds stdout; the live log is SSE only. Never read stdout back
  from memory after a restart.
- API timestamps are ISO-Z without milliseconds. They carry second precision, so
  chronological lists tiebreak on `rowid`, never on the random uuid.
- Row coercion lives in `db/rows.ts`; JSON state files go through
  `util/json-file.ts#readJsonFile` — unreadable content reads as empty and the
  caller's parser decides the shape. `tryParseJson` returns `unknown`, so every
  call site narrows itself. Neither is a `utils.ts` grab bag.
- Tag run instructions are not invalidated by `updateTagRunInstructions`: the file
  holds ports and volatile output, so analysis would rerun every iteration.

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
- The chip «Файлы задачи отсутствуют» (`task-detail/TaskHeaderCard.tsx`) is a
  `span` with `role="note"`: the accessible name is the visible label, the
  diagnosis reaches assistive technology through `aria-describedby` on an
  `sr-only` node, `title` is the mouse tooltip. `aria-label` on a role-less span
  is prohibited and replaces the visible name — deleting the attribute alone is
  not enough, the name then falls back to `title`. Date chips and the token row
  carry label words as `sr-only` text instead.
- The token row is gated on non-zero summed totals, not on "a stats object
  exists"; individual zero cells inside a non-zero row stay visible. The speed
  cell reads the same predicate.
- Pin assertions on the **channel** you are protecting: `toHaveTextContent` stayed
  green through an `aria-label` hijack because visible text never changed.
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
  quiet for `SESSION_STALE_MS`, so a hung clone cannot wedge the task. Releasing
  from `abortStaleRun` is not the mechanism — a prepare hanging before its spawn
  point has no row to abort.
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

## 5. SSE

- The frontend event-type union must cover the **whole** shared union; a missing
  member silently drops live events.
- The SSE envelope and `SessionEvent` are different shapes. Flat parsing of one as
  the other produces events that look valid and render nothing.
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
- Streams are filtered by agent/session id; a room event must not leak.
- `stream: 'mr'` and `'stdout'|'stderr'` are separate channels. Synthetic run ids
  are `issue.<issueId>.devops` / `.report`, not `{issueId}/devops`. The run id and
  the SSE filter key must match exactly.

## 6. Report artifacts

- The agent authors **`report.md` + `report.json`**; the engine renders
  `report.html` after it exits (`workflow/report-render/`). Never ask the agent
  for HTML.
- `/report/status` answers from the newest `step_runs` row with
  `iteration_id IS NULL`, never from files (`statusFromRun`,
  `routes/issues/latest-run.ts`). File presence is a fallback for an issue that
  never ran. A `running` row whose session is gone and stayed quiet is closed by
  `abortStaleRun` — the DB row survives a restart, a live badge does not.
- `report.json` is optional: a broken companion degrades to a warning, never a
  lost page.
- The renderer is split by job: `schema.ts` validates, `markdown.ts` renders and
  remembers citations, `diagrams.ts` draws SVG, `layout.ts` is the single pass
  deciding hero/answer/collapsed, `page.ts` assembles.
- Page composition is the renderer's decision: the leading `<h1>` and metrology
  line are lifted out, every execution-ish `<h2>` moves into one collapsed
  `<details>`, MR links are lifted to the header, diagrams follow the answer. A
  diagram whose title looks like process is routed into the collapsed block. The
  first screen is the answer.
- Execution details do not replay the run. Transcripts and per-step events live in
  the engine and on the task page; the report keeps only what outlives the run.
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
- Before each run the previous pair is archived to `<task>/reports/<ISO-ts>/`, so
  the agent can only write a fresh report.
- `activeReportRuns` is an issue-keyed `Set`; check and `add` are synchronous, so
  a concurrent run is refused with `409`. A report run whose pi is gone is driven
  to `failed` by `failOrphanReportRun`.
- Warnings reach the UI through `/report/status` and the `x-artifact-warning`
  header. Header values are ASCII, so a non-ASCII warning is percent-encoded —
  otherwise Node rejects the header and `/result` answers `500`.
- The report run renders through the **same card as a pipeline step**
  (`RunOutcome` / `RunStatsLine`). Its `report` field holds artifact flags, so the
  card synthesizes the verdict from run status.
- `POST /report/reembed` rebuilds the page from existing authored files; refuses
  without `report.md` (409) or while a run is active, and never touches them.
- «идёт прогон» derives from server status, not a local flag; after three failed
  polls it says unknown. `getReportStatus` validates the payload shape — a foreign
  object is an error, not a silent `running`.
- Model-leak detection scans the **authored** files only; the page inherits them.
- Report model/thinking resolution has one source for both entry points:
  `step_models.report`, else the iteration model.

## 7. Execution topology

- The planner's primary output is a decision, not a document. `plan.md` is the
  executor's brief, reaching execution as `Task brief`; the block always names the
  file as authoritative. The engine inlines the leading 12 000 characters
  (`REFINED_PLAN_CHAR_LIMIT`) at a **section** boundary (`MIN_EXCERPT`), names the
  sections that fell outside, and announces the truncation as a warning.
- The planner is not asked to fit the cap: measuring and trimming burned refine's
  self-retry budget and cut the acceptance criteria out of the brief.
- `planShapeWarnings` surfaces a missing `plan.md` and a brief citing
  `file.ts:335` — the planner's boundary is prose, so its violation must be
  visible mechanically.
- Refine's three outputs have three readers and none repeats another: `plan.md`
  (executor), `iterations/<n>/.refine.md` (report agent), long-term memory (only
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
- Extension `status` text carries ANSI SGR (pi-token-speed colors its TPS).
  `session-view/AnsiText.tsx` parses truecolor/256/dim into styled spans; raw
  rendering shows escape codes, stripping loses the colors. Widgets are not
  converted yet — no producer emits ANSI there.
- A question is eligible for active statuses **and** `needs_input`; a question of
  a finished run must not open the modal even unanswered.
- The `/result` HEAD probe distinguishes HTML from markdown and root from
  `iteration-snapshot` (`x-artifact-source`). A stale snapshot must never be
  presented as current, and markdown must not go into an iframe.
- Server answers are authoritative for questions after a reload.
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
- Killing is not the agent's tool: the devops prompt forbids `pkill`/`killall`/
  `fuser -k` outright — one `pkill -f node_modules/.bin/vite` took down this
  project's own UI. The only permitted signal is `DEV_SERVER.sh` through its pid
  file.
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
  freshness is liveness); `iterations` blocks
  `running|preparing` unconditionally and judges only `pending` by freshness,
  because nothing refreshes `iterations.updated_at` while a step runs.
  `issues.status` plays no role — a terminal issue with a dangling `pending`
  iteration is a route to re-running dead work. The crash shapes are closed at the
  source instead: a failed prepare marks the iteration `failed`, and
  `markIterationRunning` runs before the dev-server restart.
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
  the collision zone. Holding the port with a keep-alive listener was rejected —
  the dev server binds `0.0.0.0:PORT`, so the holder guarantees `EADDRINUSE`.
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
- Known open defects, kept apart: a unique index on `issues(dev_server_port)`
  would close the allocation **race**; an abandoned claim is a **leak** the index
  does not fix. The leak is closed on failure paths, conditioned on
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
  **`DEV_SERVER.sh` is never part of the cache** — it lives on one clone's disk,
  and a cached repo used to reach `test` with no server at all. When it is
  missing the step keeps `success` but names the missing script in `feedback`.
- The test account is per-repository and human-owned
  (`repositories.test_credentials`). Agents only read it, as `{{CREDENTIALS}}` in
  resolve (solo and staged), devops and test — never review, which runs nothing.
  Every receiving prompt forbids copying it into any artifact. With an account a
  mock is not an option; without one a mock must be declared in `summary` with its
  dependent scenarios named and mock-only findings kept at `low`/`info`. Empty
  string clears to `NULL`.
- The `test` step drives the browser through `agent-browser`, not a harness it
  writes itself, with `AGENT_BROWSER_DEFAULT_TIMEOUT=10000` and one
  `agent-browser batch` per scenario. A missing element after two attempts is a
  finding, not a retry loop. It is the turn count, not the command time, that
  costs the half hour.
- The tester inventories existing verification assets before authoring anything:
  the helper layer, the covering spec, `probe*` left by an earlier round. The
  covering spec runs first. Forbidding hand-written harnesses was not enough —
  the prompt never said to look at the ready ones, so a step re-implemented a
  virtual authenticator that `e2e/helpers/biometric-flow.ts` already exported.
- The tester has a stopping condition, and `ATTEMPT_LIMIT` is not it (that counts
  the engine's pipeline attempts). Coverage of the acceptance criteria ends the
  step: a baseline defect is recorded once, a broken self-written probe gets one
  fix attempt, two reproductions are enough, and the step never ends mid-edit of a
  probe. Without it almost half a test round went into debugging its own harness
  after the verdict was already known.
- Prompts are read through an mtime-keyed cache (`prompts/loader.ts`), so a prompt
  edit lands on the next step without a backend restart.
- `PrTarget` carries `repoUrl` and the pr Targets block prints it: the backend
  matches `merge_requests` entries by `repository_url` (`pr-publish.ts`), so the
  prompt's "use the exact URL from the Targets block" is satisfiable only if the
  block emits one. `runner.ts` already holds `workspace.repoUrl` to look the row
  up — dropping it there sent the agent hunting the URL through the engine's own
  source, REST API and SQLite file.
- **`review` must not execute anything, and the rule is a tool gate, not a prompt
  sentence** — a model trusts the tool it has over a sentence in a long prompt.
  `readOnlyStep` marks review and `sessionArgs` loads `read-only-extension.ts`,
  which blocks on `tool_call`: package managers, runtimes, build/lint/test
  runners, containers, network fetches, mutating `git`, `sed -i`, `find -exec`,
  `ast_grep_replace`, and every browser-driving tool.
- `codemode` is not a hole: a nested `tools.bash(...)` is a real `tool_call` with
  `parentToolCallId`, so the same handler blocks it.
- `write`/`edit` stay open — the report and narrative are the deliverable.
  Inspection stays open (`git status|diff|log|show|blame`,
  `cat|grep|sed -n|find|ls|wc|jq`) because the reviewer reads whole files.
- The ways around a first-word check are closed: running a file by path,
  redirection into anything but `/dev/null`
  or `/tmp`, and git config injection (`-c`, `--config-env`, `--exec-path`, `!`).
  Command substitution is judged by its inner command **and position** (§16):
  inspection in argument or assignment position passes, command-head position
  stays blocked (it would reopen the first-word bypass), as do nesting and
  process substitution (`<(`, `>(`).
  Single-quoted text is stripped before the substitution test and both quote kinds
  before the redirect test. Segments split on `;` `|` `&&` `||` only **outside**
  quotes — splitting inside quotes turned `grep -E "a|b"` into a script named `b`.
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
- The pi-lens rules live in the always-injected `prompts/lens.md`, not only in the
  skills: name → `symbol_search` → `read_symbol`; no name → `project_report` →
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

## 10. Tooling notes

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
- **`blocked → needs_input` is refine's alone.** A `blocked` *result* means the
  agent finished, so there is no live session and no question to answer — the old
  step-agnostic mapping parked iterations with nothing to render. `resolveStepReport`
  normalizes any other step's `blocked` to `failed`. When refine parks, `parkNeedsInput` emits a
  `question` event and answering resumes via `iteration-resume.ts`. The `question`
  tool is gated to interactive refine (`PI_SKILL_ALLOW`, never
  `PI_REFINE_AUTONOMOUS=1`).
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
  (`pr-publish.ts`) instead of deriving a new name, which force-pushed a second
  branch and opened a second MR. Resolve leaves the tree uncommitted and never
  switches branches, so no extra git call is needed.
- **A step's JSON is durable, so nothing is duplicated into the narrative.**
  `writeIterationReport` renders every step run of the iteration from the DB into
  `report-<n>.md`, which the report step reads; the live `.issue-step-result.json`
  holds only the last step's verdict. `decisions`, `scenarios` and `findings`
  therefore live in the JSON alone, while the narrative carries reasoning and the
  provenance of measurements. The rule that required them in both rested on a
  false premise — that a decision recorded only in the JSON never reaches the
  human.

## 11. Step children (subagents)

- **One shared roster, one allow-list per step.** `writeChildRoster` renders every
  child once at backend startup into `<workspaceRoot>/.child-roster`; the step
  spawn passes `PI_SUBAGENT_ROSTER_DIR` plus `PI_SUBAGENT_ALLOW=stepChildAllow(step)`
  and `PI_SUBAGENT_SCOPE=user`. Child bodies are static, so copying them per task
  bought nothing; the per-step subset is an allow-list, not which files exist.
- **A generated roster must not be `project`-scoped.** pi treats `<cwd>/.pi/agents`
  as repo-controlled and untrusted, and `findNearestProjectAgentsDir` walks up to
  the filesystem root. A fresh task folder is untrusted, so the first delegation
  raised `ctx.ui.confirm`; `confirm` is a dialog method our RPC forwards as a
  `question`, which only a human can answer — refine had one, every other step
  would have hung. The roster dir loads as operator-owned (`source: 'user'`), so
  the gate cannot select it, and no ancestor directory is consulted.
- Child ids carry the `ir-` prefix (`childAgentId`) because the operator roster in
  `pi/agents/` already has its own `viewer` and `worker` with different bodies.
  Every name a prompt or a notice prints must be the prefixed id.
- **Lyric in `prompts/`, policy in code.** A child's body is
  `prompts/child-<name>.md` plus `prompts/child-return-rules.md`;
  `child-agents.ts` keeps only name, routing description, `tools`/`excludeTools`
  and the step mapping. The toolset must not move into markdown — it is the same
  policy `readOnlyStep` enforces.
- **Frontmatter scalars are quoted.** `renderChild` emits `JSON.stringify` for
  `description`, `tools` and `excludeTools`: a description like
  `Review axis two: does the change…` is invalid YAML as a plain scalar, and
  `parseFrontmatter` throws out of `discoverAgents` — the whole roster becomes
  unusable, not just that child. The review axes carried such colons from the
  start, so their children never loaded. The guard renders the real roster and
  discovers it through the real parser.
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
  `defaultTools: ["+codemode"]` does not bring them back. Measured on pi 1.9.0
  from `sections.tools` with the `ir-recon` flags: discovery on declares 13
  tools, `--no-extensions` leaves 4 (`read, grep, find, ls`), and
  `--no-extensions -e builtin:codemode` restores `codemode` at 5 while pi-lens,
  memory and room stay out. Neither the step spawn (`sessionArgs`) nor the
  subagent extension passes the flag; the only live use is `models-probe.ts`,
  which asks for `get_available_models` and needs no tools. A spawn that ever
  wants discovery off must pass `-e builtin:codemode` alongside, or its agent
  is told to prefer a tool it does not have. `pi-spawn-isolation.test.ts` pins
  the step half.
- **A stale file can no longer widen a step.** The allow-list is the gate, so the
  old disk check (`prepareChildAgents`, fatal on a surviving foreign child) is
  gone: a step calls only the names it was given, whatever lies on disk.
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
  from `dirname(cwd)`, which is already transport-correct, because the host root
  and the container root (`/workspaces`) differ.
- The guard test imports the real extension (`pi/extensions/subagent/agents.ts`)
  and executes discovery: a roster agent must come back `user`-owned, an
  allow-list must hide everything else, and a repo-controlled agent must stay
  `project`-owned. Asserting the env value alone missed the confirmation gate
  entirely. `bash pi/extensions/subagent/link-pi-deps.sh` makes the extension's
  bare imports resolvable outside pi's own process.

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
  with a notice naming the file and the `ir-viewer` child. Loaded into every step;
  a missing file is fatal to the spawn.
- `tool_result`, not `before_provider_request`: stripping on the wire leaves the
  image in history and re-sends it every turn. `event.input` carries the tool's
  arguments, so the notice names the real path.
- The built-in `images.blockImages` cannot do this: no CLI flag, no env, its only
  setter is interactive, and turning it on globally would blind `viewer` itself.
- Children never load engine extensions, so `viewer` reads images normally. That
  asymmetry is the whole mechanism.
- Extension path resolution is **memoized**: `existsSync` per spawn put blocking
  I/O on the hot path and reddened one timing-sensitive test per run.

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

- `nestedToolUsage` returns `{ kind: 'valid' | 'malformed' }`, never `input ?? 0`:
  absent, valid and malformed must stay distinguishable. A malformed count travels
  as `usageMalformed` on `tool_result` and the card shows it beside the spend.
- Batching is taught as a shape, not a preference: `capabilities.md` carries a
  `Promise.allSettled` example, chains `await` only where the next call needs the
  previous answer, and names the single-call script as the anti-pattern.
  Independent calls belong in one turn even without `codemode`.
- **A deliverable is written once, at the end.** A narrative is a hand-off, not a
  work log; compose it after the work is finished and do not return to revise it.
  The rule lives in `output-core.md`, so every step inherits one wording.
  The report step's self-check is a gate on that write, not a second pass over a
  file it already produced.
- **A scratch file is written once.** Revising it pass after pass means a
  deliverable is being authored in the wrong place; no intermediate file may carry
  a deliverable's text. Without this bound the write-once rule is obeyed in form
  and broken in substance, because a draft is not named a deliverable.
- **Evidence is reused when it carries provenance.** A measurement states how it
  was taken, against what (real system or mock) and on which artifact. A
  downstream step reuses such a fact and cites its step and iteration, and
  re-measures only when a point is missing, the artifact changed, or the code
  contradicts it. `review` and `test` are exempt: independent verification is
  their axis. The failure mode this guards against is not a lying agent but a
  stale number and a vacuous assertion.
- **The MR description is a file, not a JSON string.** `pr` writes
  `iterations/<n>/mr-description.md`, or `mr-description-<repo>.md` per repository,
  and `mrDescriptionFromFile` (`pr-publish.ts`) reads it. The shared file is
  honoured only when exactly one repository is published, so one text cannot leak
  into several MRs. JSON `description` stays a fallback for a run that wrote no
  file. Escaping long Markdown into a JSON string is what drove the agent to
  invent a draft file and assemble the JSON through a shell heredoc.

## Step agents have no long-term memory (`tool-policy.ts`)

`stepExcludeTools()` excludes `memory_*` in addition to `room_*`, so every
pipeline agent (and devops) starts with `--exclude-tools room_*,memory_*`.
The memory tools themselves cost almost nothing; the damage is the
*content* a `memory_search` returns, not its latency: a refine search pulled an
agent-authored "Standing doc rule from the user" out of the shared store and
turned a two-sentence "check the docs for contradictions" iteration into a
four-worker audit (99 min on one worker, 16 throwaway python scripts, 108M
tokens). Workers also `memory_write` their own decisions back, so each iteration
re-injects its self-made rules into the next refine as if they were user orders.
Per-task state already lives in workspace files (`plan.md`,
`.issue-stage-*.json`, the repo's own `AGENTS.md`), which are versioned and
reviewed in the MR; the shared memory is a second, unreviewed copy that drifts.
Interactive sessions keep memory; the pipeline does not read or write it.
`memory_search` is unavailable in the current image (qmd removed —
`dotfiles-agent/README.md`); keyword retrieval is grep over the memory files.
The `memory_*` exclusion stays: the store tools still write, and a later image
may restore search.
The same exclusion covers delegated children (`child-agents.ts`): the read-only
roster (`recon`/`standards`/`spec`) previously banned `memory_write/forget/restore`
but still allowed `memory_search`, and the `worker` child had no exclusions at
all — so a step agent could delegate the memory read to a child and re-import the
stale rules. Both now carry `memory_*`. The subagent extension's generic
`CHILD_EXCLUDED_TOOLS` is left alone; the pipeline roster is the place that owns
this policy.

## 12. Devops source audit and container kill guards

The devops step may write its own products (`RUN_INSTRUCTIONS.md`,
`.dev-server.pid`, the port registry) but must leave tracked sources untouched.
Prose alone did not enforce that: a devops worker carries write/edit. Children
inherit settings-scope extensions on pi 1.9.0, but not the step's CLI guards, so
a call-time path whitelist for them would need a settings-scope extension; the
post-step audit is the cheap gate that needs neither.
`recordStepCompletion` therefore audits after a successful devops step:
`GitService.trackedChanges` (`status --porcelain=v1 -uno`) per repo workspace;
any tracked file fails the step with a notice naming repo and files, and the
persisted report becomes `fail`. Untracked products are not violations.

The shared-container kill bans (`pkill`, `killall`, `fuser -k`) are enforced by
PATH shims in `bin/guards/`: `stepAgentEnv` prepends that directory to PATH, so
the parent step and every child it spawns resolve the wrappers instead of the
system binaries. `pkill`/`killall` always refuse; `fuser` refuses only with
`-k` and otherwise execs the real binary. `kill` is untouched: it requires a
pid by nature, and the prose ban is on signals without a pid file. A post-hoc
audit cannot revive a killed port, hence prevention rather than detection.

## 13. Per-role output contract

The contract was one file every JSON-writing role received whole: the findings
ladder and its `kind` routing went to refine and pr, which emit no findings, and
the narrative/reuse/publishing sections went to report, which writes no
`iterations/<n>/.<step>.md` and carries its own reuse policy. It is now split:
`output-core.md` holds the `step_result` call, the write-once rule, the JSON
example and `status`; `output-narrative.md`, `output-findings.md`,
`output-decisions.md`, `output-reuse.md`, `output-publishing.md` and
`output-artifact-style.md` are appended per role by `CONTRACT_EXTRAS`
(`fragments.ts`). refine gets narrative + decisions; resolve gets everything;
review/test get narrative + findings + reuse + publishing; pr gets narrative +
decisions + reuse + publishing; report gets the core and artifact style only.
Artifact style stays with report because its body points at the contract for the
no-model-name rule. devops receives no contract at all (`devops.ts` calls
`withSharedFragments` without `outputContract`): its deliverable is
`RUN_INSTRUCTIONS.md`, not the step JSON.

`readPrompt` re-reads a file whose mtime or size changed, so a running backend
picks up prompt edits at the next step launch while still executing its
launch-time code. Shrinking a prompt file in place therefore hands every live
step the truncated text: a split must land in new file names, and the old file
stays whole until the process that reads it is restarted. The split is now the
single home; the pre-split whole file is deleted.
`CODEMODE_DIRECTIVE` now also requires shaping the script's output (filter,
count, list paths) instead of returning a dump: a result over the cap is
truncated with its full log in a temp file, and the truncation was being read as
the answer. `step-test.md` delegates the browser matrix to `ir-worker` children
so the page dumps stay in the child's session instead of the tester's context.


`outputContract` emits the only contract header, with the absolute result path
when the working folder is known; `output-core.md` no longer carries a header of
its own. Two headers in a row said the same thing twice.

## 14. Prompt hygiene: one home, steps before reference

Measured over the assembled prompts (every role, real builders): the shared tail
was 47–88 % of a step prompt — resolve carried 2.2k of role text inside 18.4k.
The tail is now role-scoped and the repeated rules have one home.

- **One home per rule.** write-once, `blocked` is refine's alone, the three
  provenance points, no-model-name and the severity ladder live in the contract
  fragments; a step body keeps only its own addition and points at the section.
  The report body no longer restates the no-model rule three times.
- **The axis block is role-scoped.** `step-scope.md` carries the filing rule
  (whoever can prove a defect files it); the role line at the top of each body
  carries the axis. A list of all seven steps in every prompt was reference a
  stage worker never uses.
- **Reference follows the steps.** The devops recipes (micro-frontends,
  docker-in-docker, the non-root nginx config) and the `report.json` schema sit
  after the steps and the self-check, with a pointer where they were. The devops
  steps now start at line 133 instead of 241.
- **Missing credentials is a `fail`, not `blocked`.** The credentials block and
  `step-test.md` both said `blocked` while the contract reserves it for refine —
  a contradiction that produced a verdict the engine does not route. Both now
  say `fail` with a `critical` finding naming the missing login.
- **Empty placeholders do not leave dangling labels.** The devops tag/repo
  instruction placeholders stand on their own lines: the substitution renders a
  section when there is text and nothing when there is not.
- **Children have parity.** `ir-recon` carries the same budget as the two review
  axes; the code-cite rule lives in each code child's body, so the shared return
  footer no longer hands the image reader a line about `file:line`.
- **The `pr` skill is inlined once**, and the prompt says calling `skill("pr")`
  again only repeats it.
- **Negations are phrased positively where a guard already holds.** The tester
  drives the page with semantic commands, one batch per scenario; the worker
  signals only its own pid-file process group, and pattern kills are blocked on
  `PATH`. The anti-pattern recipe (`ev(){ … }`, an eval loop) is no longer spelled
  out in the prompt that forbids it.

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
role), devops — and the children whose own tool selection allows a browser
(`childDrivesBrowser` in `backend/src/pi/child-agents.ts`, today `ir-worker`
alone; the read-only axes and the viewer are excluded by their own
`excludeTools`, not by name).

Authorship is not banned. The tester inventories what already verifies the area
and reuses it; its own script is legal for a gap it NAMES — what the semantic
commands cannot express, such as a virtual WebAuthn authenticator with PRF
(`agent-browser` 0.45.0 has no WebAuthn command, and the KOS workspace holds
1839 lines of such probes). What stays forbidden is the form, not the author: a
loop of raw-JS actions, one per turn. The fix budget follows the same split: an
optional probe gets ONE attempt, a harness that is the only way to verify a
named acceptance criterion gets THREE, and after that the step reports what
stays unverified. No mechanical guard backs this — a PATH shim against own
scripts would contradict the allowance; the measurable signal is bash calls
per scenario in the session.

The tester's body keeps the inventory, the mock/credentials rule and the stopping
conditions and points at the fragment for the driving itself. Measured on the
assembled prompts: the fragment is 4 821 chars — test 25 623 → 26 090 (its inline
copy removed), resolve 16 465 → 21 302, `ir-worker` 1 942 → 6 763. Resolve and
devops paid for rules they use less often than the tester does; §16 records the
shorter variant that decision produced.

## 16. Tool ladder, verification scope, return shape (grilling, 2026-12-11)

Five rounds of grilling settled where each rule lives and what it says. The
decisions, with the measurements that drove them:

- **The principle is global, the ladder is container-wide.** `GLOBAL_AGENTS.md`
  → *Tools & execution* carries the abstract rule: the tool that owns the job
  before its shell equivalent, because a dedicated tool returns shaped, bounded
  output while bash returns raw text you then pay to filter. The concrete ladder
  — typecheck, then lint with autofix on the files you touched, then the tests
  covering those files — lives in `CONTAINER_AGENTS.md`, which the image copies
  to `/home/agent/AGENTS.md`. pi loads context files from the working directory
  and every parent (`docs/configuration.md`), and no spawn passes
  `--no-context-files`, so every agent in the container receives it: steps,
  their children, and the human's own session — but never the host. Durability
  is the same chain the global file uses: git-tracked source, `COPY` in the
  Dockerfile, and a `docker cp` overlay in both `spawn-pi-agent.sh` and
  `attach.sh`, so an edit reaches a reused container without a rebuild. The full
  toolchain snapshot stays in the `container-environment` skill; the Dockerfile
  is authoritative. Honest toolchain fact the ladder states: `eslint_d`,
  `stylelint` and `golangci-lint` are global; `tsc`, `eslint`, `prettier`,
  `stylua`, `golines`, `ruff`, `biome`, `oxlint` are not — they come from the
  repository through `npx`, and `tsc --noEmit` is project-wide, so it runs once
  at the end rather than per file.
- **Verification is scoped; the full suite belongs to `test`.** The old line
  "Verify your own change: build/tests/typecheck" named neither scope nor order.
  Across all recorded DS+KOS resolve sessions, 274 of 552 suite runs were
  whole-suite (211 globs, 60 `npm test`/coverage, 3 bare) against 278 scoped,
  and N workers running one suite at once is N× the wait on a shared machine.
  Every resolve role — single, stage worker, solo, lead, final — now names the
  ladder, the scoped selection (named files or the runner's related-test mode),
  and whose the full suite is. The single-mode body also carries a completion
  criterion tied to the brief and the TDD rule.
- **A child's return is an index, not a second copy.** Measured returns:
  review's children averaged 22 953 chars (max 140 509) against an 8 000 rule
  they already had; resolve's averaged 8 469. The 140 509 return was four child
  reports plus a 368-char provider error — not an error dump, as first thought,
  so there was nothing to clip. The fix is structural: one line per item
  (`file:line` — verdict — a quote ≤200 chars), no prose sections, and a 6 000
  ceiling for `ir-worker`. A compression cap that pushes detail into a file the
  parent must open was rejected: it costs twice and invites contradiction
  between the summary and the file.
- **The lenses are a trigger, and the cold cache is stated.** Zero navigation
  lens calls in all recorded sessions; the only two lens calls ever were
  `lens_diagnostics`, both `unavailable`. A cold index answers
  `available: false` and starts a background build, so `lens.md` now says to
  retry once instead of walking away to grep, and devops warms the index with
  one `project_report` as its last action before the report.
- **Review's substitution ban was wider than its purpose.** The guard blocked
  every `$(…)`, so collecting a file list for a linter cost two turns. The inner
  command is now classified by the same rules as a top-level command: inspection
  in argument or assignment position passes; execution inside, nesting, process
  substitution (`<(…)`) and a substitution in command-head position stay blocked
  — head position would reopen the first-word bypass (`$(echo npm) test`, or a
  legal scratch write plus `$(cat /tmp/x)`). Escaped `\$(…)` is a literal, per
  bash semantics, and an unclosed delimiter fails closed. The scanner's
  cyclomatic complexity (23) is a recorded advisory, not a defect: a quote-state
  scanner branches per delimiter, the same shape as the existing `segments()`;
  splitting it would hide the state machine rather than simplify it. The
  prompt's inspector list is synced with the code (`rev-parse`, `basename`,
  `stat`, `jq`, …); `xxd` is allowed by the code but not named in the prompt —
  it is not installed in this container.
- **DevOps failures are bounded and visible.** Two fix-and-recheck rounds, then
  the exact error in `## Notes` and an explicit "not running" report; the task
  page shows that state where the port would be, instead of silence. Empty
  `{{REPOS_NAMES}}` / `{{REPOS_REQUIRE_DEV_SERVER}}` render as `(none)`, not
  empty backticks.
- **Driving rules are sized to the role.** `browser-driving-brief.md` goes to
  resolve, its staged roles and devops; the full fragment stays with `test` and
  the children whose tool selection allows a browser. The dead-end wording
  "as the step's verdict describes" (devops has no verdict contract) became
  "an unverified scenario with the exact error" in both variants.
- **`bash` has no default timeout** (pi's tool schema) and its output streams
  into the stall watchdog, so a long suite runs in the foreground with a
  progress reporter. `capabilities.md` states it; background plus `sleep N;
  tail` is for a process that must outlive the call. Measured before: 1 037 s of
  sleep across 37 calls, 24 `sleep N; peek` cycles.
- **The output contract comes last.** `buildStepPrompt` appended the contract
  before the step fragments, so review's method (`review-standards.md`) landed
  after the JSON schema it must satisfy. Body → fragments → contract now.

Withdrawn after measurement, recorded so they do not return as "unfinished":

- *pr inline → skill call*: the user reversed it — the step needs that context
  anyway and reads the skill regardless. `PR_SKILL_PATHS` stays.
- *refine's "124-line brief template"*: there is no template. Those lines are
  §3 sizing and §4 brief rules — the step's decision contract — and the `refine`
  skill already points at them instead of copying them.
- *severity-routing dup in `output-findings.md`*: `severity.md` is a fragment of
  review and test only; resolve gets `output-findings.md` without it, so that
  sentence is resolve's only source for the blocking levels.
- *children's extension economy* (~15k tokens of baseline context, 524 MB per
  spawn): deferred until the delegation change is measured. `--no-extensions`
  removes built-in tools, so it needs a design, not a flag.

Measured on the assembled prompts, before → after: resolve 22 035 → 20 343,
devops 34 651 → 32 544, report 32 583 → 31 898, the five staged roles
−2 023…−2 218 each; review 25 664 → 26 668 (inspector list + substitution rule),
and the shared fragments add 320–612 to every other step. Corpus total
285 557 → 274 150 chars (−11 407, −4.0 %).
