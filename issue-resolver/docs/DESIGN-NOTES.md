# Design notes — invariants the code cannot express

Comments in this repository were removed on purpose: the code is expected to be
self-documenting. What is left here is the knowledge that **cannot** be derived
from reading a function — ordering rules, protocol quirks, race guards and
failure semantics that exist because of a specific bug or constraint.

Read this before changing the areas listed below. If you add a rule that a
future reader could break without noticing, add it here instead of a comment.

---

## 1. Pipeline and step order

- Every step is optional: a pipeline may run `resolve` alone, `refine →
  resolve → pr`, or any other subset in canonical order. No step may assume a
  neighbour exists — a prompt that hands work to “the `review` step” or “the
  `test` step” is dead advice when that step is not in the pipeline; name the
  condition or say it in `summary` instead.
- Canonical step order is `refine → resolve → review → test → pr`
  (`backend/src/workflow/iteration/pipeline-order.ts`, mirrored in
  `frontend/src/views/task-detail/constants.ts` and
  `frontend/src/components/IssueForm.tsx`). The engine always executes in
  this order no matter what order the API received (`iteration.steps`,
  `issue.pipelineSteps`); `resolve` must never run before `refine`.
- The form order is presentation only: it must not change launch semantics.
- `git add -A` is excluded via `.git/info/exclude` (never committed). This is
  best-effort and idempotent; a failure must not abort workspace preparation.
- A step is `timeout` (not `fail`) when the error text/report says so — the
  distinction is textual, because the runner reports both through one channel.
  See `stepOutcome` in `backend/src/workflow/iteration-report.ts`.
- A step's report is persisted even when writing it fails (disk, permissions):
  report persistence is logging and must not take the iteration down.

## 2. Iterations, queue, statuses

- One agent at a time per iteration is an invariant of the queue and of the
  concurrency accounting (`backend/test/iteration-queue.test.ts`).
- Queue slots are one `running`, one `pending` and one `draft` per issue, and the
  checks do not depend on a `running` row existing: creating or repeating while a
  `pending`/`draft` is queued answers `409` (`A pending iteration already
exists…`). Without that rule an idle issue accepted a second `pending` and the
  execution order drifted away from the numbering (`#2 → #4 → #3` in a real run).
- An iteration only becomes terminal through `completed`/`failed`; anything else
  leaves `startNextPendingIteration` never firing.
- **`pending` is a claim on the next free slot, not a start.** Whoever frees the
  slot starts it, so every path that frees one calls `startNextPendingIteration`.
  *State of this tree:* only the tail of `runIssueIteration` does. The queue route, the
  sessionless abort branch and the boot resume described below belong to the resume wave,
  which is not committed here — `backend/test/iteration-queue-advance.test.ts` is untracked
  and fails 6 of 10 on this tree for exactly that reason. The paragraph is the contract that
  wave has to meet, not a description of what ships today:
  the tail of `runIssueIteration`, `POST /iterations/:id/queue` (a draft queued
  while the issue is idle) and the sessionless branch of
  `POST /iterations/:id/abort` (an orphaned `running` row). `resumePendingIterations`
  does the same at boot, after `reconcileInterruptedRuns`, because a restart kills
  the process that would have fired the trigger. A status flip on its own is not a
  start: the queue route used to only write `pending`, so a draft queued 28 minutes
  after the running iteration had finished waited for a trigger that had already
  happened (DS 2.0 iteration 26, zero `step_runs`, an hour in `pending`).
- The one-agent-per-issue guard lives in `startNextPendingIteration` — it returns
  early while the issue has a `running` or `preparing` iteration — and not in its
  callers, so a new trigger cannot start a second pipeline by forgetting the check.
- `runIssueIteration` re-reads the iteration row before preparing and returns a
  terminal row as it is. Abort during preparation writes `cancelled`, and without
  that read the prepare→run path resurrected the cancelled iteration to `running`
  and ran the whole pipeline.
- `refine` runs before `resolve` because the planner must not ask the user for
  what the task already states.
- Stage outcomes survive a restart only inside one iteration and one plan:
  `backend/src/workflow/stage-run.ts` writes `.issue-stage-manifest.json`
  (`iterationId` + plan-shape signature) and deletes every `.issue-stage-*.json`
  when the manifest disagrees, so a previous iteration's file is never read as
  the current result. Resume decisions live in that module only.
- After a terminal status the backend spawns the report agent fire-and-forget;
  such a run must never take the iteration down (`backend/src/workflow/report-spawn.ts`).
- Starting an iteration has exactly one implementation:
  `backend/src/workflow/start-iteration.ts` (`startIteration` + `iterationPrepareDeps`).
  Issue create, issue start, iteration repeat and the pending queue all call it;
  a fourth hand-rolled prepare→run copy is how the four call sites drifted apart
  (different failure marking, different fire-and-forget) before.
- Status values are declared once in `shared/src/status.ts` as frozen objects and
  never written as literals in code (see `CODING_STANDARDS.md`). Three statuses
  coexist here and are easy to mix: `TaskStatus` on an issue or iteration,
  `StepRunStatus` on one step run, `StepReportStatus` on the report a step
  writes. The wire values are the keys, so a value is greppable
  (`StepRunStatus.needs_input` ↔ `"needs_input"`); `StepRunOutcome`
  (`shared/src/step-result.ts`) is the only place that maps evidence to a
  status, and `aborted` outranks everything else in it.
  The ban is machine-checked: `closed-set-literals` (`eslint.config.mjs`)
  collects every frozen declaration in `shared/src` at lint time and flags a
  bare-literal comparison anywhere in `backend/src`, `frontend/src` and
  `shared/src` — tests are exempt, and every waiver in `CLOSED_SET_EXCEPTIONS`
  carries its reason. So declaring a member, or a whole new set, turns untouched
  code in another wave red: that error is the derived set expanding, not the
  editing wave's sloppiness, and the fix belongs to whoever owns the comparing
  file. A per-package «eslint clean» claim therefore proves nothing about the
  repo; the run that counts is `npx eslint backend/src frontend/src shared/src`,
  plus the HEAD version of any file whose domain you extended
  (`git show HEAD:./path | npx eslint --stdin --stdin-filename path`): a clean run
  on a live tree proves nothing about inertness, because the owner of the broken
  file may have fixed it before you measured.
- **A blocker is a `major` or `critical` finding; a cycle ends when none is
  left.** `blockingFindings` (`shared/src/step-result.ts`) decides the move:
  `fail` with only `minor`/`low`/`info` advances like a pass, and a `pass` is
  never overridden by severity. The safe side is explicit — `fail` with no
  findings, an unreadable severity, and a `findingsMalformed` report are all
  blocking. `MAX_PIPELINE_ATTEMPTS` is the last line, not the only exit: its
  `needs_input(max_attempts)` fires only when blockers remain after the budget.
  Without the severity gate the loop was unbounded in practice — five review
  rounds, each honestly closing the previous list and finding a fresh one,
  because a fix is new code and the prompt put the whole change set in scope.
- **`review` proves from `file:line`, `test` proves from a reproduction.**
  Neither fills the other's role: review runs nothing, test judges no names,
  structure or duplication. The rule is `prompts/step-scope.md`, appended to
  every step prompt; the missing-test severity lives in `prompts/severity.md`.
  Why it exists: a defect filed by both verifiers costs two development cycles.

## 3. pi processes and sessions

- `--session-id` **resumes** a session if the id exists. Every report attempt
  therefore uses `reportPiSessionId(runId, stepRunId)` (`` `${runId}.try-${stepRunId}` ``)
  so a new report never starts from the previous attempt's near-full context.
  The control/SSE address stays `SessionAddress.forIssueRun(id, 'report')` —
  those are two different ids and must not be conflated.
- Session addresses are dot-separated (`run.<stepRunId>.s2.w1`), never slashes
  (`shared/src/session-address.ts`).
- The sessions root is `PI_SESSION_DIR` (our override) or
  `<PI_CODING_AGENT_DIR>/sessions` (`backend/src/pi/session-paths.ts`). Every
  step passes `--session-dir` explicitly, so the root only decides where the
  archive looks when `PI_STEP_SESSION_DIR=off` hid the directory from the spawn;
  a root computed differently is an archive that finds nothing to move. Pi also
  reads its own `PI_CODING_AGENT_SESSION_DIR`, which nothing here sets — if that
  variable ever enters the image, this function has to follow it.
- Room name is per task: `issue-<issueId>`; otherwise the default room applies.
  Without an explicit room an agent must not join the caller's room.
- Tool policy is deny-by-default for the tools pi declares: an allowlist
  replaces the whole selection, so a forgotten entry is a lost capability, not
  an extra one (`backend/src/pi/tool-policy.ts`). **An allowlist does not remove
  MCP tools** — `--tools` keeps every MCP tool unless an entry starts with
  `mcp__` — and MCP stays on for every step by decision: `prompts/capabilities.md`
  and `prompts/devops.md` promise the `web-search` server, and a step that loses
  it guesses at a toolchain quirk instead of looking it up. A read-only step is
  therefore held by the guard's name patterns, not by the spawn: pi names an MCP
  tool `mcp__<server>__<tool>` with every non-alphanumeric character replaced by
  `_` (`createMcpToolName`), which is why `chrome_devtools` in
  `read-only-extension.ts` matches the `chrome-devtools` server. A new MCP server
  whose tools mutate something needs a pattern there, because no spawn flag
  screens it. `defaultTools: ["+codemode"]` in the settings image is what keeps
  `codemode` present on a spawn that does turn MCP off (see the Pi section of the
  dotfiles `AGENTS.md`).
- `room_*` is never offered to an engine step agent, in **every** topology.
  `stepExcludeTools()` (`backend/src/pi/tool-policy.ts`) is the one policy and
  every spawn the engine owns passes it as `excludeTools`: single-agent steps,
  the staged resolve — workers, stage coordinators and the final lead, carried
  by `StagedResolveOptions.excludeTools` and forwarded in `runAgent`
  (`backend/src/workflow/staged-resolve/agents.ts`) — plus devops, the report
  run and retro. `sessionArgs` turns it into `--exclude-tools room_*`. Rooms
  stay an interactive human facility: a step agent that could
  `room_send_message` would hand work to a peer outside the iteration's
  one-agent-at-a-time accounting, and nothing in the pipeline would observe or
  time it out. The exclusion is unconditional rather than derived from the
  topology, so a topology added later inherits it; a spawn that builds its own
  options object has to carry `excludeTools` itself.
- Project-local resources are refused on the command line, not inherited:
  `sessionArgs` passes `--no-approve`. RPC mode has no trust prompt, so without
  the flag an unattended step follows `defaultProjectTrust` or the saved
  decision in `~/.pi/agent/trust.json` for the checkout — and a folder the human
  once trusted in their own pi would load *that repository's* `.pi/extensions`,
  `.pi/settings.json` and `.pi/mcp.json` into the step, ahead of our guard.
  Global settings and our own `-e` extensions are unaffected: trust gates
  project files only.
- The model probe is the one spawn that turns MCP off: it asks
  `get_available_models` and nothing else, so `--no-mcp` there costs no
  capability, and `--no-approve` plus `--no-extensions` ride with it, because a
  project's own `.pi/mcp.json` must not decide which servers a model listing
  sees (`PROBE_ARGS`, `backend/src/pi/models-probe.ts`).
- A dead extension says which one: `extension_error` carries `extensionPath`
  and the hook name, and `extensionErrorText` (`backend/src/pi/rpc-events.ts`)
  puts both in the message, because pi reports a throwing handler only for the
  hooks it wraps (`message_end`, `tool_result`, `user_bash`, `context`,
  `register_*`, `turn_end`) — the file and the hook are the whole diagnosis.
- `tool_call` is not one of the wrapped hooks: a raise there propagates to the
  agent loop, which turns it into an *error tool result* naming the thrown
  message. So a guard that dies mid-step blocks the tool rather than letting it
  through — fail closed — and the residue on the wire is a
  `tool_execution_end` with `isError`, no `extension_error`.
- A grilling round rides the `editor` dialog, not a new wire method: pi's
  `extension_ui_request` union is one question → one answer
  (`select`/`confirm`/`input`/`editor`) with no batch shape, and `ctx.ui.custom()`
  is TUI-only. The `round` tool (`backend/src/pi/round-extension.ts`, loaded for
  refine via `roundStep`) passes the whole formatted round as `editor` prefill and
  returns the edited text; no backend mapping change was needed. The frontend
  (`round-format.ts` + `InlineQuestion`) parses the ❓/➡️ round into one reply
  field per question, pre-filled with its recommendation, so each answer is edited
  separately; a non-round editor prefill falls back to a single textarea.
  Submitting unchanged accepts every recommendation.
- Timeout handling is a ladder of attempts, each with its own grace window. A
  live but silent run must be killed (no output bumps the counter), while an
  attempt in flight must not let the window fire twice; the guard moves down the
  ladder instead of holding the run (`backend/src/workflow/timeout.ts`).
- A summarization retry is two events, and both are `retry_start`:
  `summarization_retry_scheduled` carries attempt/maxAttempts/delayMs, and
  `summarization_retry_attempt_start` — the one that says the sleep is over —
  carries `source` (`compaction`/`branchSummary`) and the compaction `reason`
  (`backend/src/pi/rpc-event-map.ts`). The closed sets live in
  `SummarizationRetrySource` and `CompactionReason` (`shared/src/status.ts`), so
  an unknown value on the wire narrows to `null` rather than passing through.
  The view-side guard narrows the same way instead of dropping the row, so a
  frontend older than the backend still shows the attempt without its origin.
  That narrowing happens inside `isSessionEvent` (`narrowWireOrigin`,
  `frontend/src/api/sse/guards.ts`) — the one choke point every ingest funnel
  shares, so the SSE stream and the REST history behave alike — and it is the
  one guard that writes: an out-of-set string is replaced by `null` on the
  freshly parsed record. The write is idempotent and null-only; a non-string
  still fails the guard.
  Both facts stay in the session log, and the view collapses them into one row:
  `analyzeEvents` folds an origin-only `retry_start` (no attempt/delay/error —
  the `attempt_start` shape) into the still-open retry of the same kind, and
  `retry_end` closes it, so a later attempt opens a new row. A compaction retry
  that never reaches the wire is what a stall looks like from the outside.
- Abort closes the session, then produces an `aborted` result — waiting for a
  process that will never settle is not an option.
- Every run must terminate: a crashed or hung pi must never leave a step
  `running` forever.
- A step's status is derived from evidence, never from silence
  (`stepRunOutcome` in `shared/src/step-result.ts`). Two absences are failures:
  the model never answered, and the step left no **fresh**
  `.issue-step-result.json`. Exit code 0 with a missing report used to read as
  `success`, which is how a task whose agent could not reach pi at all ended as
  «Completed» with nothing done. A run that produces artifacts instead of a step
  report says so explicitly with `requiresStepReport: false` (the report agent);
  no other caller may relax the default. `aborted` is part of the same input and
  outranks every other signal: an aborted run is `aborted`, never `failed` or
  `success`, whatever the exit code or the report says.
- `modelReplied` means "some evidence the model answered": an assistant stream
  event from the parser (`sawAssistantReply`) **or** `stats.assistantMessages >
  0`, since either alone can be missing while the other is present. `undefined`
  means unknown and is never treated as silence — a fake runner, an older pi or
  a stats payload without that field must not turn into a failure
  (`backend/src/pi/rpc-session.ts`).
- The `answer_model` session event names the model and the effort level that
  actually produced an answer, not the ones we asked for: `responseModel` (the
  concrete model the provider reports) and `providerThinkingLevel` (the
  provider-native effort) come from the authoritative `message_end` message.
  The event is emitted on change only — a fingerprint of the four fields — so a
  step that answers forty times at the same level contributes one line. Without
  it a virtual model that resolves to another one, and a provider that clamps
  an effort level, both look exactly like the request.
- Cost carries its own provenance: `SessionCost.fromProvider` and
  `SessionStats.costFromProvider` are true only when every contributing usage
  report was billed (`usage.cost.totalFromProvider`); absent means the number
  is a catalog estimate, and the frontend prints those with `≈`. The flag is
  sticky-false across an agent's session
  (`backend/src/pi/registry/usage.ts`), and an aggregate is provider-reported
  only when every part is (`sumSessionStats`, `shared/src/step-result.ts`). A
  total nobody billed must not read as an invoice.
- A failed run without a report persists a synthesized `fail` report carrying
  the reason (`STEP_FAILURE_TEXT` / `failureReportOverride` in
  `backend/src/workflow/step-failure.ts`) and publishes it as an error notice.
  An empty report field is what made these failures invisible to the step card,
  the retry feedback and the report agent. A `pass` report from a run whose
  model never answered is overwritten the same way: the verdict cannot be
  trusted when the writer never spoke. Any other failure keeps the report the
  agent wrote — only the agent can say what it found.

## 4. Database

- SQLite `NULL` does not conflict in a `UNIQUE` index, so iteration-level and
  issue-level step runs need **two** partial indexes
  (`step_runs_iteration_step_attempt_unique`, `step_runs_issue_step_attempt_unique`).
  One combined index would not catch duplicates.
- The `step_runs` rebuild runs with `foreign_keys = OFF`: `DROP TABLE` with FKs
  enabled would cascade into `step_outputs`. Indexes are created after the
  migration, `issue_id` is backfilled from `iterations`.
- `step_outputs` holds stdout; the live log is SSE only. Do not read stdout
  back from memory after a restart.
- Timestamps that go to the API are ISO-Z without milliseconds
  (`toISOString().replace(/\.\d{3}Z$/, 'Z')`) — one shape everywhere.
- Row coercion helpers live in `db/rows.ts` (`nowIso`, `parseJsonColumn`) and
  JSON state files go through `util/json-file.ts#readJsonFile`, which has the
  same lenient contract: unreadable or malformed content reads as empty instead
  of throwing, and the caller's parser decides whether the shape is acceptable.
  `tryParseJson` returns `unknown`, not a caller-chosen `T`: the JSON text does
  not know the type, so every call site narrows the value itself (see
  `CODING_STANDARDS.md`, "Untrusted input keeps three states").
  Neither is a `utils.ts` grab bag: a new helper belongs next to the concept it
  serves, not there.
- Tag run instructions are not invalidated by `updateTagRunInstructions`;
  otherwise analysis would rerun every iteration, because that file contains
  ports and volatile output.
- Timestamps carry second precision (see above), so two rows written in the same
  second share `created_at` and the tiebreaker decides the order. Chronological
  lists therefore tiebreak on `rowid` (insertion order) — `step_runs`, `tags`,
  `tag_repositories`, `repositories` — never on the row's uuid, which is random.

### DDL vs drizzle schema

`backend/src/db/ddl.ts` (raw `CREATE TABLE`) is the source of truth for databases
that already exist, `backend/src/db/schema.ts` is the drizzle typed surface; when
the two disagree, the DDL wins and `schema.ts` is corrected — never the other way
round, and never through a migration. Three columns are missing from the DDL on
purpose: `devops_model`, `devops_thinking_level` and `worker_count` exist in
`schema.ts` and are added by `ensureIssueColumns`/`ensureIterationColumns`, so a
fresh database converges through migrations and a diff there is not a bug. What
*was* real drift is now aligned in `schema.ts`: the `ON DELETE CASCADE` foreign
keys on `issue_repositories.issue_id` and `iterations.issue_id`, plus the
`issue_files_issue_id_idx`, `issue_files_iteration_id_idx` and
`retro_runs_created_at_idx` indexes that only the DDL had. `step_runs_*_unique`
looks like it is missing from the DDL too, but it is created from
`STEP_RUN_UNIQUE_INDEXES` (re-applied by the `step_runs` rebuild) — not drift.

### Dev-server entry point

`issue_repositories.dev_server` names the one repository whose `DEV_SERVER.sh` the
engine starts for the issue. `bootstrap_enabled` no longer means that: it only says
"generate DevOps instructions and install dependencies". Cardinality is 0 or 1 per
issue, held by the partial unique index `issue_repositories_dev_server_unique`
(`ON issue_repositories(issue_id) WHERE dev_server = 1`). It is declared in
`schema.ts` and created by the migration only — never in `ddl.ts`, for the reason
below — while the column itself lives in both, because a fresh database never runs
the migration and an old one must gain the column before the index.

- The migration seeds the flag **only when it adds the column**: `dev_server = 1`
  goes to `MIN(rowid)` among the `bootstrap_enabled IS NOT 0` rows of each issue, so
  a task keeps the entry point it effectively had before. A re-run must not re-seed —
  that would silently roll back a human choice to the first candidate.
- The index is created **strictly after** the seed. Databases from before this column
  routinely hold several bootstrap rows per issue, so indexing first aborts the
  migration on `UNIQUE constraint failed`.
- For the same reason the index is **not** in `ddl.ts`, even though the column is:
  `createDb` execs the whole DDL on the existing file *before* `runMigrations`, and
  SQLite parses and validates a partial index's `WHERE` clause even under
  `IF NOT EXISTS` — on a database that predates the column the server dies at startup
  with `no such column: dev_server`. A conditional index on a column added by a
  migration has exactly one creator: the migration. The `schema.ts` declaration stays,
  because it only describes the schema for drizzle and never executes.
- `setDevServerExclusive` is the only **in-place** writer of the flag: it clears the whole issue,
  then sets one row, inside the caller's transaction, so the partial index never sees
  two entries. It takes the transaction, not the client, for that reason. Insert paths write
  the column directly — the legacy `PUT /issues/:id` (`issue-crud.ts:185`) and create
  (`issue-create.ts:118`) — which is why the exclusivity rule has to hold there too; see the
  legacy-PUT section below.
- Deleting the entry row never promotes another one. The issue is left with zero
  entries — which is a valid state meaning "no dev server" — until a human picks.
- The column is the only source of truth. Routes and the apply pipeline re-read
  `issue_repositories`; the entry point is never carried as a separate argument or
  cached in a workflow input, because a second copy of it drifts.
- `dev_server: true` requires `bootstrap_enabled`: `DEV_SERVER.sh` is generated by the
  DevOps agent, which is only run for bootstrap rows, so the gate has to be rejected
  at validation (`400`) rather than stored as a checkbox that starts nothing.

### Follow-ups deliberately left out of this wave

- **A signal-killed clone still leaves an accepted corpse.** Cleanup covers a transfer that
  throws inside `prepareRepos`; a clone killed by OOM or a container stop never reaches the catch,
  and the reuse gate treats `.git` as proof of completion. Measured on `kill -9` at 2 / 3.5 / 4.5 /
  5.5 s: the target keeps `.git` with an empty worktree and `git rev-parse --verify HEAD` fails, so
  a corpse is detectable. Costs: `existsSync` 0.7 µs, `rev-parse` 3.3 ms, `fsck --connectivity-only`
  24 ms on 382 MB (~0.3–1 s at 5 GB) — per-read `rev-parse` would add ~330 ms to one `GET /issues`
  over 50 issues × 2 rows. Recommended shape: a marker at
  `<target>/.git/issue-resolver-workspace-ready`, with legacy checkouts accepted and backfilled on
  the write path, so the flag, the repair predicate and the reuse gate keep one stat-based
  definition. It is its own change: it must edit the gate, `missingCheckouts` and the mapper
  together.
- **`updateStepRun` reads the whole row back**, `events` included, three times per apply and once
  per progress heartbeat, across 19 call sites in 12 files. Narrowing it is a separate change with
  its own acceptance.

### `workspace_missing` means a missing checkout, not a missing folder

`workspace_missing` answers **"does this task still have work to do?"**, not "is there a
directory?": it is true when at least one stored repository has no checkout it can use —
`findCheckoutFor(hostDir, row)` returning a state other than `ready`
(`backend/src/issues/mapper.ts`, `backend/src/git/checkout.ts`). For a row the engine builds,
analyses or pushes, an incomplete clone counts as missing; for a reference row it counts as
present. A task with zero stored repositories is always false. The banner, `clonesReady`,
the empty-delta repair and the devops target resolution read that one gate — a user-visible
flag reading a different one is how this whole class of bug starts. It used to be
`existsSync(hostDir)`, and `git/prepare.ts` creates that directory before the first transfer,
so the flag answered "present" for the whole clone window — measured at ~50 s on an 800 MB
repository, with the UI banner clearing over an empty folder. **The directory name of a
clone is not part of the contract; its `remote.origin.url` is.** The canonical name
(`repoName(url)`) is trusted by position; any other directory counts only when its
`remote.origin.url` is that repository (`isSameRepository`, depth ≤ 3, ≤ 400 directories,
dot-dirs and `node_modules` skipped). The gate is literally one function —
`findCheckoutFor(hostDir, repo)` over `createCheckoutLookup(hostDir)`, answering
`{state: ready | incomplete | absent, dir}` from a frozen `CheckoutState`; the role rule is
private inside it. Its five readers are `issues/mapper.ts` (the flag), `git/prepare.ts` (the
transfer's skip), `prepare-issue-workspace.ts` (`clonesReady`), `repos-apply.ts` (the
empty-delta repair) and `devops-targets.ts` (the manual run's targets). The fallback walk runs
once per workspace per lookup and is memoised, while the canonical directory is re-inspected
on every call, so a clone appearing mid-request is still seen and the issue list pays at most
one scan per task — none for a healthy workspace. Before, four
copies of the same URL-derived expression each claimed a checkout at
`reference/bw-clients` was missing, so every iteration start re-cloned a multi-GB reference
repository. Consequence to keep in mind: a repository found under a non-canonical name is
used **there**, so a `create_mr = 1` row living at `reference/bw-clients` would be committed
and pushed from that directory.

A shallow (`.git/shallow`) or partial (`remote.origin.partialclonefilter`,
`remote.origin.promisor`) clone counts as **existing** — it stops the multi-GB re-clone and
clears the missing-workspace banner for a reference row — but it is never eligible as the
**working** directory of a row the engine will build, analyse or push
(the role rule is `bootstrap_enabled != false` or `create_mr = true`, private inside
`findCheckoutFor`). The role travels **with** the URL — `GitPrepareInput.repositories` is a
list of `RepoToPrepare`, not parallel `repoUrls`/`baseBranches`/`fullCheckouts` arrays, so no
index can be short and silently mean "not full".

The canonical directory is trusted by position for a **reference** row only. For a row the
engine builds, an incomplete canonical directory is not an answer: `findCheckoutFor` returns
`incomplete`, and `git/prepare.ts` completes it **in place** (`git/repair-checkout.ts`) —
`git fetch --unshallow origin` for `.git/shallow`, and `git config --unset
remote.origin.partialclonefilter` plus `--unset remote.origin.promisor` followed by
`git fetch --refetch origin` for a blobless clone (git ≥ 2.36). Repair in place rather than
move aside, because the entry/dev-server readers derive `<dir>/<repoName>` from the URL, a
second copy doubles the peak disk of a multi-GB repository, and completing what is there
deletes no operator work; if the clone is still incomplete afterwards prepare raises
`полный клон не получен: <name> остался shallow/blobless` — a named failure, never a working
directory on a broken object store. A full copy under another name still rescues the row
without any transfer. Every recognised checkout, not only a fresh clone, gets the hygiene
(`core.longpaths`, `index.lock` removal); it is non-fatal, because a read-only reference
directory must not abort a prepare that used to succeed.

Known limit, not yet closed: `iteration-dev-server.ts`, the artifact readers in
`repos-apply.ts` and `routes/issues/report.ts` still derive a directory from the URL name.
All of them read inside the **entry/dev-server** checkout, which the engine always clones
canonically, so none is reachable today; a hand-moved entry checkout would expose them, and
`{{REPOS_REQUIRE_DEV_SERVER}}` renders a *name*, so a nested entry would make the prompt
comparison and the path disagree by construction.

Two devops failure reasons, both user-facing and joined by `; ` in `step_runs.feedback`:
`клон отсутствует: <name>` is reserved for genuine absence, while
`клон неполный (shallow/blobless): <name>` means a clone exists but cannot serve as the
working directory. One string for both would send the operator looking for a missing
directory that is right there — the same kind of lie as a `running` row with no agent.

The user-visible chip «Файлы задачи отсутствуют»
(`frontend/src/views/task-detail/TaskHeaderCard.tsx`) states both answers — a missing folder
*or* only a shallow/blobless clone — with the transfer clause limited to rows the engine
builds or pushes. It is a `span` with `role="note"`: the accessible name is the visible label
(`aria-label` from the same constant, WCAG 2.5.3), the diagnosis reaches assistive technology
through `aria-describedby` pointing at a rendered `sr-only` node, and `title` stays the mouse
tooltip built from that same text. `aria-label` on a role-less `span` is prohibited and, where
honoured, replaces the visible name with the whole 240-character diagnosis — deleting the
attribute alone is not enough, because the name then falls back to `title`. The date chips
(`Создана`/`Обновлена`) and the token row in `tasks-list/IssueStats.tsx` carry their label words
as `sr-only` text instead of an `aria-label`, so neither the label nor the value is dropped.
The token row itself is gated on the summed totals of the latest completed iteration being
non-zero, not on "a stats object exists" — a run that consumed nothing no longer prints
«↓0 ↑0 ⤓0». Individual zero cells inside a non-zero row stay visible: they are real data.
The speed cell «⚡N t/s» reads the same predicate, so the two cannot disagree; the producer
already guarantees it (`pi/rpc-parser.ts` computes speed as output/elapsed and returns no speed
unless `tokens.output > 0`), so the gate hides only a stale or foreign speed value over zero
tokens, never a real measurement.
`TaskDetail.workspaceMissing.test.tsx` pins the four causes as substrings, the accessible name,
the description link and `description.textContent === title`. The lesson is about the *kind* of
pin: the token row already had a fixture rendering all three spans, but its assertions were
`toHaveTextContent`, and an `aria-label` hijack never changes visible text — so the suite stayed
green while the accessible name was a different string. An unpinned string, or a pin on the
wrong channel, is how this drifted silently through three sites.

- Zero repositories falls out of `Array.some` on an empty list; it is not a special case, and it
  flipped one existing assertion (`issue-service.test.ts:233`, a task with `repositories: []`).
- The mapper reads repositories in eight columns and iterations in fifteen, because it runs for
  every issue of every list call. Dropping a column from the iterations projection is a compile
  error, so a future wide column surfaces as a type error rather than a silent read.
- Still open, and a different change: `.git` appears early in `git clone` and a transfer that
  throws leaves the partial target behind, so a killed clone reads as present. Closing that needs
  either partial-target cleanup or a completeness signal.

### The legacy PUT is a second writer of the entry point, and it no longer invents one

`PUT /issues/:id` deletes and re-inserts every repository row, so it cannot demote a sibling in
place the way `setDevServerExclusive` does; exclusivity there is structural — exactly one index
can match. What it must not do is decide the entry point itself. It used to promote the first
`bootstrap_enabled` row whenever the payload omitted `dev_server`, which moved a human's choice
without asking, and promoted a *different* row when the entry row was deleted, against the rule
above that deletion leaves zero entry rows until a human picks one.

Now the entry index is resolved the way the new endpoint resolves it: an explicit
`dev_server: true` wins; otherwise a row that omits the flag and matches a stored entry row on
the same `(repository_url, branch_name)` identity keeps it; otherwise there is no entry row.
Two explicit entry rows are refused in the route with `409 multiple_dev_servers`, the same code
and body shape as the new endpoint.

- The check lives in the route, not in `updateIssueRequestSchema`: `parseBody` maps every zod
  issue to `400` with no `code`, so a schema rule cannot produce the required answer and would
  make the route check unreachable. `requireBootstrapForDevServer` already arrives through
  `withRepositoryRules`.
- The guard's job is to **refuse instead of choosing for the operator**; the index is the last
  line, not the first response. Three trees, each measured on a copy with the same payload of two
  `dev_server: true` rows:

  | tree | answer |
  | ---- | ------ |
  | pre-fix write honouring each row's flag, no guard | `500`, log `UNIQUE constraint failed: issue_repositories.issue_id` |
  | structural write (`index === entryIndex`), guard removed | `200`, first requested row wins, second silently demoted with a fresh `updated_at` |
  | full fix | `409` with `code: multiple_dev_servers`, stored rows untouched |

  So the structural write is what prevents the constraint violation, and the guard is what
  prevents a silent choice — the same refusal the new endpoint makes through `resolveEntryId`.

### Run instructions belong to the issue's repository row

`RUN_INSTRUCTIONS.md` is generated per task checkout, not per registry repository, so it is
cached in `issue_repositories.run_instructions` / `run_instructions_status` and
`RunInstructionsPort` (`prepare-workspace/types.ts`) is keyed by `issueRepositoryId`.
`getCredentials` stays keyed by URL: credentials belong to the repository account, not to one
checkout row. Reading prefers the row's own column and falls back to the registry mirror;
writing always targets the row by id and mirrors to `repositories` by URL afterwards. Before
this, a generated cache was **dropped** whenever the URL had no registry row
(`dbRunInstructionsStore` matched only `repositories.url`), which is exactly the case of a
repository added by editing a live task.

- `id` reaches the workflow because `listIssueRepositories` returns it and
  `RunIterationInput['repositories']` requires it. Making the field optional would only move
  `undefined` into the runtime and take the compiler away from the producers.
- Three consequences are accepted, not defects: `saveFailed` clears the row *and* the mirror,
  so a failure hides the previous instructions; two rows of one URL share the registry cache
  until each has generated its own; the mirror writes to **every** registry row matching the
  URL, which is inherited from `updateRepositoryRunInstructions`.
- The Repositories page and the issue API keep reading the mirror. Exposing the row column is
  a separate change; the page has no notion of "this task's checkout".
- The legacy `PUT /issues/:id` deletes every row and re-inserts new ones
  (`routes/issues/issue-crud.ts`), so it carries the pair over by `(repository_url,
  branch_name)` inside the same transaction, matched with `isSameRepository` — the same
  "same repository" predicate the migration backfill and the mirror use, because one form of
  a link (browse) and its clone form must not silently lose the cache. `PUT /issues/:id/
  repositories` does not need it: it updates surviving rows by id.
- The columns are added by migration and backfilled from the registry only for rows that are
  still `NULL`/`unknown`, so a re-run never overwrites what an operator changed since.
- The preparation's skip is keyed on **both** the row's status and `RUN_INSTRUCTIONS.md`
  in that task's checkout (`prepare-workspace/instructions.ts`). That same condition also
  decides whether a `post-prepare` devops run is **recorded at all**: the step_run is opened
  at the spawn point (`openDevopsSession`, awaited immediately before the first
  `deps.devops(...)`), not before cloning. It used to be opened for the whole clone window —
  a row `running` with zero events and no agent behind it, holding the `isDevopsRunActive`
  claim, which is what made `POST /issues/:id/devops` answer 409 for the length of a re-clone
  and the UI look hung. A `running` devops row now implies an agent. The same resolution
  covers the manual path: `resolveDevopsTargets` (`workflow/devops-targets.ts`) resolves each
  target once with `findCheckoutFor`
  and hands the resolved relative directory to the agent, to `clearDevOpsArtifacts` and to
  the entry dev-server; the agent's `repoPath` argument is that path, while `repoName` stays
  the repository name used by `{{REPO_NAME}}` and by the `{{REPOS_REQUIRE_DEV_SERVER}}`
  comparison. `runDevOps`'s `repoPath` is a **required** parameter: an optional one whose
  default was the name let a caller silently reassert the canonical-name assumption, which is
  the bug this whole section exists to remove. Status alone would lie:
  the migration backfill and `getStatus`'s registry fallback can each report `generated`
  for a row whose own clone was never analysed, and `DEV_SERVER.sh` cannot be inherited —
  it lives on the disk of one clone. `POST /issues/:id/devops` deletes both files first,
  so a manual restart passes the gate by construction, and the edit path never consults
  it: `runDevopsAgent` works on the delta it is handed, which is how a row whose branch
  moved is re-analysed while its status still reads `generated`.

Mutual exclusion during preparation is an **in-memory claim** (`workflow/prepare-claim.ts`),
taken synchronously when `prepareIssueWorkspace` starts and released in its `finally`.
`POST /issues/:id/devops` answers 409 `workspace preparation in progress` while it is held,
and `runDevopsAgent` returns without spawning, because both paths share
`SessionAddress.forIssueRun(issueId, devops)`. The claim is deliberately **not** a `step_run`,
so a `running` devops row still implies an agent — deferring the row to the spawn point had
removed the only marker behind `isDevopsRunActive`, which let a manual run start a second
agent during a long clone.

Exclusion is **two-way** and lives at the acquisition point. `openDevopsSession` answers
whether the devops slot was acquired: if a manual run already holds
`SessionAddress.forIssueRun(issueId, devops)`, `prepare-workspace/instructions.ts` latches and
reports every remaining row as `{step: devops, status: warning, message: 'пропущен'}` instead
of starting a second agent. Not a gate at `start-iteration.ts`/`iteration-resume.ts`: a manual
run can start *after* the entry check, and the collision concerns one step, not the container,
the clones, the install or the pipeline. The preparation's claim answers 409 in the window
before any session exists — the two guards cover different windows and neither is enough
alone.

The claim carries its own deadline: `util/active-runs.ts:createActiveRunWatch(staleMs)` records
the last workspace-progress event and `isWorkspacePreparing` prunes anything quiet for
`SESSION_STALE_MS` — the same liveness rule `abortStaleRun` applies to `step_runs`. A quiet
preparation loses the block on its own, so a hung clone cannot wedge the task, while a live one
keeps it because every phase beats: clone heartbeats, install heartbeats (the install reporter
is wired on the preparation path too, `prepare-workspace/install.ts`), the container and
dev-server steps. Releasing from `abortStaleRun` is deliberately **not** the mechanism: a
prepare that hangs before its spawn point has no devops row to abort, while an orphan row from
an older crash would clear a live claim and restore the collision.

A deferred DevOps run is recorded, not hidden: `runDevopsAgent` answers
`{outcome: finished | blocked, reason}`, `applyRepositories` closes its synthetic marker as
`StepRunStatus.skipped` with the reason in `feedback` (already-active run / preparation in
progress / session could not be opened) and emits one `пропущен` warning per repository, and
`syntheticDevopsNotice` reports `skipped` alongside `failed` so the DevOps panel shows it.
`statusFromRun` maps `skipped` to `RunState.idle` — an unmapped status falling through to
`running` is exactly how a run that never happened looks forever live.
The notice carries the marker's own terminal status: `DevopsNotice.status` is a `StepRunStatus`
read from the row that won the ordering (`latest-run.ts:syntheticDevopsNotice`), so a deferred
run arrives as `skipped` and a broken one as `failed` — the panel keeps the failure wording for
failures instead of flattening both readings into one vague sentence. The field is populated,
never inferred: `null` for a `running`/`success` marker means there is nothing to report at all.

A dev-server failure with no agent behind it (every row served from the instructions cache, so
no session was opened) is recorded as a **terminal row**: `createFailedStepRun` on `step_runs`
with `step = devops`, `iteration_id = NULL`, `context = 'post-prepare'` and
`feedback = dev server не запущен: нет <repoName>/DEV_SERVER.sh`, which
`GET /issues/:id/devops/status` surfaces as `feedback`. Without it the reason was persisted
nowhere. The message names the **repository**, not the directory, while the filesystem calls
keep the resolved relative path; the `workspace_progress` `dev_server` error event stays as
the live surface.

## 5. SSE

- The event-type union in the frontend must cover the **whole** shared union;
  a missing member silently drops live events (`frontend/src/api/sse.ts`).
- The SSE envelope and `SessionEvent` are different shapes. Flat parsing of one
  as the other produces events that look valid and render nothing.
- The response flushes its first byte explicitly: without it a proxy buffers
  headers and `EventSource` never opens.
- A room event must not leak into another agent's stream; the stream is filtered
  by agent/session id.
- `stream: 'mr'` and `stream: 'stdout'|'stderr'` are separate channels from the
  session events; devops/report use synthetic step run ids built by
  `SessionAddress.forIssueRun` — `issue.<issueId>.devops` and
  `issue.<issueId>.report`, not `{issueId}/devops`. The run id and the SSE
  filter key must match exactly or live events land in no buffer at all.

## 6. Report artifacts

- The agent authors **`report.md` + `report.json`**. `report.html` is rendered
  by the engine (`backend/src/workflow/report-render/`) after the agent exits,
  so the page exists whenever the markdown does. Never ask the agent to write
  HTML.
- `/report/status` answers from the newest `step_runs` row of the issue
  (`iteration_id IS NULL`), never from the files: `statusFromRun`
  (`routes/issues/latest-run.ts`) maps an active or non-terminal run to
  `running`, a terminal one to its own `success`/`failed`. `report.md` presence,
  then `lastReportFailed`, then `idle` are the fallbacks for an issue that never
  ran, and only those are process-local. `/devops/status` has the same shape. A
  `running` row whose session is gone and which stayed quiet for the window is
  closed as `failed` by `abortStaleRun` — the DB row is what survives a restart,
  a live badge is not.
- `report.json` is optional and small: a broken companion degrades to a warning,
  never to a lost page.
- The renderer is split by job: `schema.ts` validates `report.json`, `markdown.ts`
  renders the md subset and remembers cited screenshots and ASCII figures,
  `diagrams.ts` draws SVG, `layout.ts` is the single pass that decides what goes
  to the hero, the answer and the collapsed block (headings, metrology, MR
  links, metric kinds, ASCII duplicates), `page.ts` assembles the document.
- Page composition is the renderer's decision, not the author's: the leading
  markdown `<h1>` and the metrology line (`Status`/`Generated`/`Iterations`/
  `Repositories`) are lifted out of the body, every `<h2>` section whose title
  matches an execution pattern (`execution`, `итерац`, `шаг`, `timeline`,
  `change set`, `findings`, `reproduction`, …) moves into the single collapsed
  `<details>` at the end, together with iteration-ish metrics, and diagrams are
  appended after the answer text — a diagram whose own title looks like process
  ("Шаг × итерация", "Iteration timeline") is routed into the collapsed block
  instead. Links to merge/pull requests are lifted into the header, so the MR is
  reachable from the first screen while the section that mentions it stays in
  the details. The first screen is the answer: verdict,
  metrics, contents, answer body.
- Execution details do not replay the run: no iteration timeline, no
  step-by-step retelling. Step narratives, session transcripts and the
  per-step events live in the engine (`step_runs`, `step_outputs`, sessions) and
  on the task page; the report keeps only what outlives the run — change set,
  open findings with provenance, MR links, reproduction recipe, metrology.
- Diagrams explain the answer, never the process. Kinds are `flow` (architecture
  as-is → to-be, data flow, control flow; nodes may carry a status, edges may
  carry a label), `bars` (measurements backing the answer), `matrix`
  (criterion × option, module × responsibility) and the sanitized `svg` escape
  hatch. There is deliberately no timeline kind: iteration timing is on the task
  page and inside the collapsed block, and a process diagram above the answer
  hides the answer.
- Screenshots are cited where they prove something: a markdown image
  (`![caption](screenshots/x.png)`) or a plain mention of the file name in a
  paragraph, list or table cell. The renderer turns a mention into a figure at
  that spot, marks the file as used and inlines it as WebP at full resolution
  (`bin/embed-screenshots.mjs`); only files nobody cited reach the closing
  gallery. Base64 must never pass through a tool call — the argument gets
  truncated and generation costs minutes per image.
- Inlining is a step of the run, not a manual repair: `runReportAgent` renders
  the page, then calls `embedReportScreenshots` on the same workspace (Node, no
  Python), and records a warning if placeholders survive. A page that still has
  `data-slot` after the run is a bug in the pipeline, never in the operator. The
  same file mentioned twice yields two figures: a citation marks the file as
  used (so it leaves the gallery), it does not forbid a second placement.
- Screenshots are not lazy: `loading="lazy"` on an image with unknown intrinsic
  size gives it a zero-height box, and the browser never starts loading it —
  the reader scrolls past empty space. The page is self-contained, so there is
  nothing to save by deferring.
- The output stays a single self-contained file that opens from `file://`.
  External fonts/CDN/scripts are forbidden, inline negative-test scan lives in
  `backend/test/report-render.test.ts`.
- Before each run the previous pair is archived into `<task>/reports/<ISO-ts>/`:
  the archive empties the root, so an agent can only write a fresh report, and
  `running` is the only in-flight signal.
- `activeReportRuns` is an issue-keyed `Set`; the check and the `add` are
  synchronous, so a second concurrent run is refused explicitly (`409`).
- A report run whose pi process is gone can never settle on its own — the abort
  route drives it to `failed` (`failOrphanReportRun`), otherwise the `running`
  badge and its heartbeat stay forever.
- Warnings reach the UI two ways: the JSON body of `/report/status` and the
  `x-artifact-warning` header of `/result`. Header values are ASCII by protocol,
  and engine warnings are written in the user's language, so a non-ASCII value
  is percent-encoded — otherwise Node rejects the header and the whole result
  endpoint answers `500`, which reads to the user as «отчёта нет».
- The report step compacts long-term memory before writing, and it is the only
  step that does: the pipeline ends there, so a stray entry written by an early
  step is never cleaned by anyone later, and memory is re-read at the start of
  every session, which makes its size a cost paid by every later agent. The rule
  is deletion-first and reversible — `memory_forget` by match string returns a
  recovery id, `memory_restore` undoes it — because a rewrite of the whole file
  blind loses facts silently and cannot be audited afterwards. What must survive
  a pass: a `#decision` that still governs the code, a `#lesson` whose trap can
  recur, and entries belonging to other repositories (the file is shared).
- The report run is shown by the **same card component as a pipeline step**
  (`RunOutcome` / `RunStatsLine`): live transcript while it runs, one-line
  verdict plus a stats line once it ends, and the transcript behind «Развернуть».
  Two separate renderings of the same thing is how the report kept a live-looking
  block after a finished run. The report step's own `report` field holds artifact
  flags, not a step verdict, so the card synthesizes PASS/FAIL from the run
  status and only falls back to the stored payload when it is a real step report.
- `POST /report/reembed` rebuilds `report.html` from the existing `report.md` +
  `report.json` and inlines the screenshots again — the manual repair path when
  inlining or the page build failed. It refuses without `report.md` (409) and
  while a run is active, never touches the authored files, and records its
  warnings so `/report/status` shows them.
- The report section derives «идёт прогон» from the server status, not from a
  local flag: the poll retries, and after three consecutive failures it stops
  claiming a run and says the status is unknown. A stuck «Генерируется» with a
  live spinner is the symptom of the opposite (trusting a sticky local flag), so
  `getReportStatus` also validates the payload shape — a foreign object is an
  error, not a silent `running`: the payload must carry the `artifacts` object,
  which the real endpoint always sends. `getReportRun` is validated the same way
  — a foreign body must not be drawn as a run card.
- Model-leak detection scans the **authored** files (`report.md`,
  `report.json`) only: the generated page inherits the markdown, so scanning it
  would report one defect twice.
- Report model/thinking resolution has one source for both entry points
  (terminal iteration and manual `POST /report`): `step_models.report`, else the
  iteration model. Otherwise «Обновить» would build on pi's default while the
  terminal run used the iteration model.

## 7. Execution topology

- The planner's primary output is a decision, not a document: how big the task
  is, and how many executors/stages it takes. `plan.md` is the executor's brief —
  it reaches the execution step as `Task brief` (read from `plan.md`, falling back
  to `summary`), so decisions settled in the interview are not re-litigated
  downstream. The block always says `plan.md` at the working-folder root is the
  authoritative text, so the inlined part is a convenience, never the source:
  the engine inlines the leading 12 000 characters (`REFINED_PLAN_CHAR_LIMIT`),
  and past that the executor reads the file. The cut is a **section** boundary —
  the last heading that still leaves at least half the budget inside the excerpt
  (`MIN_EXCERPT`), so no section is chopped mid-sentence — and when no heading
  fits that window the cut falls back to a plain slice at the limit. Either way
  the excerpt names the sections that fell outside, the `Task brief` block tells
  the executor to read them before touching code, and the truncation is announced
  as a warning in the live log rather than silently shortening the brief. The
  planner is not asked to fit the cap: `step-refine.md` states the inline budget
  as a fact about the engine and forbids measuring or trimming the draft, because
  the cap costs nothing but the squeezing burned refine's self-retry budget on
  `wc -c` loops and cut the acceptance criteria — the sections the prompt lists
  last — out of the brief the `test` step relies on.
  Two more guards keep the prompt's rules observable
  instead of trusted: a missing `plan.md` and a brief that cites `file.ts:335`
  both surface as warnings in the run log (`planShapeWarnings`) — the planner's
  boundary is prose, so its violation has to be visible somewhere mechanical. Sizing comes before the plan:
  `single` is the default, and a split has to be earned by independent parts or
  by an ordering constraint.
- The refine step's three outputs have three different readers and none repeats
  another: `plan.md` (the executor's brief, overwritten every iteration),
  `iterations/<n>/.refine.md` (this iteration's delta for the report agent) and
  long-term memory (only what a later task could not read from the code). A
  decision copied into two of them becomes two sources that disagree after the
  next iteration.
- The planner decides **what** changes and why; the executor decides **how**.
  The boundary and its reasons are `prompts/step-refine.md` §1a; file paths stay
  allowed for one purpose only — the ownership map that keeps parallel workers
  off each other's files.
- `refine` is the single decision point for topology. The engine follows it
  deterministically: a staged plan with `mode: stages` whose declared stages are
  all well-formed, otherwise one agent. `parseExecutionPlan` keeps every declared
  stage — only its fields are normalised, a missing or non-numeric `index`
  becomes `0`, and a present but unusable `executors` becomes a `NaN` marker —
  so the gate can reject the plan and name the malformed stage instead of
  executing it minus that stage or with a different executor count. The mode is
  `single` or `stages` and nothing else: any other mode makes the plan
  unreadable, and an unreadable plan is a planner error — the same path as a
  malformed stage, never a silent single-agent run. Declared stages are checked
  before
  the plan is counted as staged, so a plan whose stages are all malformed still
  names the first one. One stage with several executors is a parallel
  wave and skips the stage coordinator — the final lead integrates the workers
  itself, so a wave costs N+1 agents, not N+2. One stage with one executor is
  `single` and is rejected as a planner error.
- `worker_count` is a scheduling limit, not a plan limit: it is how many
  agents may run at the same moment. It never shrinks a plan — the number of
  stages is unlimited, and a plan that declares more parallel executors than
  the limit is rejected rather than clamped. The engine re-runs `refine` with
  the exact cause (`executionPlanProblem` returns one specific reason — too many
  executors, no valid stages, a malformed stage with its position, a stage whose
  decomposition entry count differs from its executor count, top-level executors
  on a staged plan, a one-stage-one-executor plan, or a `single` plan that
  declares more
  than one executor). A plan that is present but unreadable — an unknown mode, a
  value where an object belongs — is rejected on the same path by the refine
  gate, which turns the report's unreadable-plan marker into a plan problem, and
  spends
  refine's own self-retry budget on it (`MAX_SELF_RETRIES.refine`, shared with
  refine crashes); once that budget is spent, the iteration fails and `resolve`
  never starts. A cap of 1 therefore means "one stage at a time", not "one agent for
  the whole task".
- Stages are renumbered to 1..N; strict order is stage executors → stage
  coordinator → next stage.
- If **all** wave/stage agents returned `pass`, `resolve` is never `aborted` —
  otherwise the iteration would be marked `cancelled`.
- The coordinator is not started when there is nothing to coordinate; it would
  append to the report and leave the iteration half-open.
- If every worker fails for its own reason (push rejected vs network/token vs
  branch conflict), the failure reasons are reported per repository instead of
  collapsing into one.

## 8. Frontend

- `views/TaskDetail.tsx` is composition only (~400 lines): the header card,
  modals, iteration launcher and each stateful concern live in
  `views/task-detail/` — one `use*.ts` hook per concern (live SSE buffers,
  subscription, step-runs, result artifacts, question feed, step-log modal,
  devops, files, dev servers, jira preview). Add state to the hook that owns
  the neighbouring state; do not grow the view.
- `TaskDetail` mounts directly in tests, so it guarantees a `QueryClient`;
  otherwise any `useQuery` throws `No QueryClient set`.
- The task list is not kept fresh by SSE: `views/TasksList.tsx` runs one
  `useQuery(queryKeys.issues)` with no `refetchInterval`, and `TaskCard` chips are pure props
  (the only per-issue subscription is the delete countdown in `tasks-list/useIssueDelete.ts`).
  A background effect that starts from the list therefore shows in the list only after the next
  refetch — which is why stopping a dev server has to patch the caches by hand rather than
  assume a poll will fix it up.
- Stopping a dev server from the task list patches every copy of the pair the client holds:
  `withDevServersStopped` (`views/tasks-list/format.ts`) nulls `dev_server_port` and
  `dev_server_pid` together in `localIssues` and in the `queryKeys.issues` cache, and
  invalidates `queryKeys.issue(id)` for the detail. A single-source helper is the point: the
  badge in `TaskCard` is gated on the port alone, and clearing one field of the pair is what
  left a stopped server visible.

- `src/index.css` is the hand-written stylesheet (Tailwind 4 `@import` plus the
  session/editor rules); `src/animations.css` holds the shared keyframes and
  animation utilities. `frontend/dist/assets/*.css` is generated — never edit it.
- All HTTP imports go through `api/client.ts`; the `api/endpoints/*` modules are
  internal and are not a second public surface.
- Modals close on Escape through `hooks/useEscapeKey`; do not hand-roll a window
  listener per modal. The card frame itself — overlay, `role="dialog"`,
  `z-50`, close button, Escape — lives once in `components/ModalShell.tsx`
  (`layout="card"` for centred dialogs, `layout="full"` for the full-bleed
  viewers such as the step log and the report). A modal that draws its own
  overlay is a bug, not a variant.
- A run's result renders through one component: `components/RunOutcome.tsx`
  (live box, aborted, empty, or the parsed step report inside a shared frame)
  plus `RunStatsLine` below it. `prefix` (`step | report | devops | retro`)
  both names the `data-testid` family and nothing else, so any new run kind is a
  prefix, never a fourth renderer. Where a run's payload is not a step report
  (retro's markdown), it goes into `body` and keeps the same frame. A run's
  transcript is never a permanent block above the frame: it sits behind the
  «Развернуть» action, and retro's inline disclosure uses that same label.
- Live step status from SSE wins over the `stepRuns` snapshot; the snapshot is
  not updated while a step runs.
- A question is eligible not only for active statuses but also for
  `needs_input` — a step that finished with a blocked report still has to
  surface its question, otherwise the task sits in `question` showing nothing.
- A question of a finished run must not open the modal, even unanswered —
  persistent refine questions would pop up during resolve.
- The `/result` HEAD probe distinguishes HTML from markdown and root from
  `iteration-snapshot` (`x-artifact-source`); a stale snapshot must never be
  presented as the current report, and markdown must not be fed into an iframe.
- Server answers are authoritative for questions: after a reload, already
  answered questions must not resurface; the union with local optimistic ids
  degrades to the previous behaviour when the request fails.
- `report.md` presence is not report readiness: the endpoint serves the last
  completed iteration's report, so readiness is "at least one completed
  iteration".
- Deep links (`/tasks/<id>/result`) fire once per mount; a ref suppresses
  re-renders.
- Deletion subscribes to SSE **before** issuing `DELETE`, otherwise the fast
  phases and `issue_deleted` are missed; a timeout drops the placeholder and
  warns that the task may be partially deleted.
- The delete timeout (`DELETE_TIMEOUT_MS`, 15s) is a **stall detector, not a
  total-duration deadline** (`views/tasks-list/useIssueDelete.ts`). It is re-armed
  on every `issue_deleting` phase and **cancelled outright once the DB record is
  gone** (`removing_container` / `removing_workspace`). The record is deleted at
  `removing_db_record`, so from that point the task *is* deleted; the remaining
  container removal and `rm -rf` of the workspace (Angular `node_modules` can take
  far longer than 15s) are best-effort background cleanup. The old fixed deadline
  waited for `issue_deleted` at the very end and fired during that normal slow
  cleanup, so every real-world delete showed «Таймаут удаления… обновите страницу»
  even though it succeeded. Progress is still shown through the phases and the
  card is removed on `issue_deleted`; only a genuine pre-DB-removal stall now
  raises the notice.

## 9. Workspace, files, security

- Attachment reads are confined to the task's `attachments/` folder (path
  traversal guard, also in `bin/embed-screenshots.mjs`).
- The workspace root lives on the host bind mount so artifacts survive container
  and room re-creation; `/home/agent/.issue-resolver` would sit on the
  ephemeral overlay layer.
- Archive order is deterministic (by `relPath`), so archives are reproducible.
- The origin allow-list is one source of truth for CORS reads and mutating
  routes: wildcard is never propagated (a local API must not be opened by an
  accidental `*`), and the env is re-read on every call so tests and runtime see
  changes. A mutating request whose `Origin` matches the `Host` header is
  accepted as same-origin: the browser sends `Origin` on its own POSTs, so
  without that rule the UI is usable only on `localhost`, and opening it on a LAN
  address or a forwarded port turns every action into `403 origin not allowed`
  while reads keep working. The frontend dev-server proxy therefore sets
  `changeOrigin: false` — rewriting `Host` to the proxy target breaks exactly
  that comparison.
- The entry port belongs to the system, never to the agent: `allocateDevPort`
  hands out one port per issue from `5100–5299` and stores it on
  `issues.dev_server_port`, a new iteration reuses it (`reserveDevPort`) and only
  moves when the old one is genuinely busy — a moving URL is one the human has to
  open again. A run that produced no `RUN_INSTRUCTIONS.md` gives the port back
  and clears the column, because the UI must not offer an address where nothing
  listens. Upstream repositories take their own ports outside that range and
  record them in `WORKSPACE_INSTRUCTIONS.md`.
- Dev-server ownership is proven, never assumed. `pidServesDir` reads
  `/proc/<pid>/cwd` (falling back to the `ISSUE_RESOLVER_WORKSPACE` env the
  engine passes to `DEV_SERVER.sh`), and `.dev-server.pid` is trusted only while
  the pid is alive *and* that cwd sits inside the repo
  (`readOwnedDevServerPid`): a reused pid must never let a workspace adopt — or
  `stopDevServerProcess` kill — an unrelated process. A stored port is reused
  only when it is free or held by that same issue's process; otherwise the run
  takes a fresh port from `allocateDevPort` before the prompt is rendered, so
  `--strictPort` never hands the agent an `EADDRINUSE` to "fix". Killing is not
  the agent's tool at all: the devops prompt forbids `pkill`/`killall`/`fuser -k`
  outright — one `pkill -f node_modules/.bin/vite` in this shared container took
  down the issue-resolver's own UI and the agent's shell with it (`exit 143`) —
  and the only permitted signal is `DEV_SERVER.sh` through its own pid file. The
  engine also starts `DEV_SERVER.sh` itself after the run when nothing answers
  on the port, so a server that never detached is a reported detail, not a failed
  step.
- `applyRepositories` takes only the **pre-edit snapshot** as an argument and re-reads
  the current row set from `issue_repositories` (`listIssueRepositories`) to compute the
  delta — the same source-of-truth rule `devops-run.ts` and `iteration-dev-server.ts`
  follow after the entry point moved onto the column. Passing the post-edit list in as
  well would give the background job a second copy of the truth, which goes stale
  against a concurrent edit and silently restarts the wrong repository.
- Editing repositories re-runs preparation for the **delta** only
  (`workflow/repos-apply.ts`): added rows are cloned, added/bootstrap-enabled rows
  are installed, DevOps runs for added rows, rows whose branch or bootstrap flag
  changed and the entry point when it moved. A row that only lost `create_mr`
  triggers no agent at all, because a re-run would regenerate instructions the
  repository does not need again.
- The dev server restarts when the entry point moves or disappears, not when an
  unrelated repository changed: `stopDevServer` in the delta is
  `entryChanged || devops touches the entry row`. What gets stopped is
  `stoppedUrls` = the previous entry plus the rows that left the list — never every
  row of the old list, because a non-entry repository whose server happens to be up
  is not part of this edit.
- Restarting the dev server never leaves a task without a recorded reason.
  `restartDevServerForIteration` stops the live pid, releases the claim and nulls the pair
  *first*, then asks `allocateDevPort`: allocating before the stop cannot work, because
  `reserveDevPort` probes with a real bind and would see our own listener still holding the
  port, so the task would change its dev-server URL on every iteration. Restoring the old pair
  on failure would be a lie — by then the process is stopped and the claim released, so the
  recorded port is neither live nor ours. The honest outcome is `null, null` **plus** a closed
  `step_runs` row carrying the message, because `workspace_progress` is not persisted and the
  SSE hub keeps no history: without that row, an operator who opens the page after the fact
  has no way to learn why there is no vitrine. Both failure shapes go through one helper
  (`failDevServerRestart`): the allocator refusing, and a `DEV_SERVER.sh` that is missing or
  not executable.
- Stopping releases the port only when the entry is gone. A moved entry keeps
  `issues.dev_server_port` *and* its in-memory owner, so the next run reuses the same
  URL (see the entry-port rule above); releasing on every stop would leave the column
  naming a port another issue is free to take. Only `dev_server_pid` is cleared, since
  that process is dead.
- Order is stop, then delete files: `readOwnedDevServerPid` needs the pid file to find
  the process, so removing `DEV_SERVER.pid` first would orphan a running server.
- Cleanup is per row: a repository that left the list, or lost `bootstrap_enabled`,
  has its `RUN_INSTRUCTIONS.md`, `DEV_SERVER.sh`, pid and log files removed — the same
  four files `clearDevOpsArtifacts` removes before a DevOps run. The url-keyed
  `repositories.run_instructions` cache is deliberately not cleared: it belongs to the
  repository, not to this issue, and other issues reuse it.
- A background apply never fails the issue: a clone or install error marks only the
  `step_runs` row it created (`context = 'repos-edited'`, `iteration_id = NULL`) as
  `failed`, publishes `step_status`/`workspace_progress` for the devops session
  address, and leaves `issues.status` and the current iteration untouched. The edit
  itself already succeeded; the agent that failed is retriable by hand.

- The edit gate is "active **and** not orphaned", and the predicate differs between the
  two tables because only one of them has a heartbeat:
  - `step_runs`: a devops row blocks while it is `pending | running` **and**
    `!isSessionStale(updated_at, now)` (`ACTIVE_STEP_RUN_STATUSES` in
    `routes/issues/repositories.ts`). A terminal row never blocks, however fresh — a finished
    apply must not lock the list for the heartbeat window. The session refreshes
    `updated_at` on `SESSION_HEARTBEAT_MS`
    (`pi/agent-session.ts`), so freshness *is* the liveness signal there — and a
    `running` row left behind by `kill -9` releases the task after the window instead of
    answering 409 until a restart or a manual abort.
  - `iterations`: `running | preparing` block unconditionally; only `pending` is judged
    by freshness. Nothing refreshes `iterations.updated_at` while a step runs (its
    writers are `iteration-status.ts`, prepare, `reconcile.ts` and the control routes),
    so a staleness-only predicate would open the list under a live agent — that is worse
    than making a human wait.
  - `issues.status` plays no role on purpose: `db/reconcile.ts` hands a `pending`
    iteration back to a finished task and `iteration-queue.ts` picks exactly
    `status = pending`, so "terminal issue + dangling pending iteration" is a route to
    re-running dead work, not a way out of a lock. The crash shapes that produced it are
    closed at the source instead: a failed prepare marks the iteration `failed`, and
    `markIterationRunning` runs before the dev-server restart.
- Both gates run twice: once before validating the list and once directly before the
  write transaction. `remoteBranchState` sits between them and can take ~10 s per row,
  which is long enough for an iteration to start. A per-issue lock was considered and
  rejected: the window is one transaction, and the re-check costs nothing.
- `applyRepositories` writes its own `step_runs` row (`step = devops`,
  `context = 'repos-edited'`, `iteration_id = NULL`) as `pending` **before** it touches
  the workspace, and closes it with the outcome. Without that marker the window between
  the route's transaction and the DevOps agent's own row is unclaimed: two edits in a
  row would clone twice, and a clone/install failure had nowhere to be recorded. Every
  progress event touches the marker, and `prepareRepos` re-emits `running` for the repository
  it is transferring every `SESSION_HEARTBEAT_MS`, so neither a long install nor a clone that
  runs for twenty minutes looks orphaned to the gate above. When the DevOps agent runs it
  creates its own row as usual — one edit can therefore leave two `repos-edited` rows, the
  apply and the agent. A failed start leaves the agent row `failed`; a row the agent still
  owns is left alone — the sibling sweep that used to close other people's rows is gone,
  because a zombie `running` marker with a later rowid silenced the failure notice.
- A synthetic `devops` row must never be mistaken for a DevOps run. `step_runs.context` holds
  the trigger for real runs and a marker name for synthetic ones (`repos-edited` from the
  apply, `dev-server-restart` from a failed dev-server restart), and `getLatestStepRunForIssue`
  filtered only by `issue_id` + `step` — so `GET /issues/:id/devops/status` reported the newest
  **marker**: a timed-out clone replaced a successful DevOps run in the panel, and
  `/devops/run` served the marker's empty log. The set of synthetic contexts is now closed in
  `shared` (`SyntheticDevopsContext`, `SYNTHETIC_DEVOPS_CONTEXTS`), both writers take their
  value from it, and the repository query excludes them — the exclusion lives in the repository
  rather than the route so the next caller cannot forget it. A failed restart row also has to
  be created already terminal: a `pending` row would keep the busy gate closed until
  `SESSION_STALE_MS` even though nothing is running.
- Excluding the markers left a second hole, now closed: for a task whose only devops rows are
  markers, the panel said `idle`, `/devops/run` answered 404, and the reason recorded in
  `step_runs` was shown nowhere. `GET /issues/:id/devops/status` therefore carries an optional
  `notice` — `{context, feedback, at}` — rendered as a warning next to the idle state, while
  `status`/`run` keep meaning "the last real run" and the 404 stays. The key is omitted
  entirely when there is nothing to report, so an unchanged response is byte-identical.
  Three rules behind it: the row comes from `getLatestSyntheticDevopsRun`, a four-column
  query, **not** `listStepRunsByIssue` — that selects every column and `step_runs.events`
  holds the whole agent event array, which a polled endpoint must not drag per row; the
  notice requires `status = failed` with non-empty feedback (the text is trimmed at the edges,
  never rewrapped or paraphrased — internal newlines survive), so a newer successful marker
  suppresses an older failure on purpose (the last automatic action finished cleanly, older
  history belongs to the timeline); and ordering is `created_at DESC, rowid DESC` while `at`
  reports `updated_at` — the two columns answer different questions, do not swap them.
  The `rowid` tie-breaker is load-bearing, not decoration: `nowIso` has second precision, so a
  failed transfer and its successful retry one second later share `created_at`. Measured over
  HTTP on a disposable instance — the notice cleared only because of `rowid desc`; ordering by
  either timestamp alone returned the failed row and left the warning on screen.
  The panel does not request the run log when there is no `runId`, so an idle task with a
  notice makes no 404 request at all.
- Saving an unchanged list repairs a checkout that is missing. The delta of an idempotent
  Save is empty, and before this it returned 200 having done nothing — so a row whose clone
  had died (a transfer killed by the old five-minute limit) had no recovery from the
  repositories panel: the row was in the database, the directory was absent, and the delta
  said "no change". An empty delta now re-transfers the stored rows whose checkout is not
  `ready` (`findCheckoutFor`, `git/checkout.ts`), the same predicate `git/prepare.ts` uses to
  skip a transfer, so "absent" here and "present" there cannot disagree — and a reference
  checkout under another name is no longer "missing", so a Save with an unchanged list does
  nothing for it. Because the gate reads the role, a Save on a task whose **build** row has a
  shallow canonical clone now repairs it in place instead of doing nothing. Three deliberate limits: it fires **only** on an
  empty delta (a non-empty one stays delta-only, which a route test already pins); it is
  transfer-only, so install, DevOps and the dev server stay driven by the delta and an
  idempotent Save never spawns an agent; and it deletes nothing — a directory without `.git`
  may hold artifacts, the repair only writes where a clone is missing. The gate is disk
  presence, **not** `bootstrap_enabled`: the production row that needed it was
  bootstrap-disabled and entry-disabled, so the obvious gate would have skipped exactly the
  row that was broken.
- `runDevopsAgent` derives the workspace paths, the run-instructions store and the
  stored port *before* opening the session, so `startDevopsSession` is the last statement
  that can fail outside its `try`. That order is the fix for a permanent lockout: the
  session registers the issue in the module-level `activeDevopsRuns` as its final action
  (`devops-session.ts`) and only `finishDevopsSession` removes it, so a throw anywhere
  between registration and the `try` left the issue permanently active — every later
  devops run then returned early through `skipIfActive` without an error, and this route
  kept answering 409 `devops_active`. A throw inside `startDevopsSession` propagates to
  `applyRepositories`. The row's owner is its only writer: `startDevopsSession` closes the
  row it created, with the real reason, and then propagates; `failApply` closes its own
  marker and nothing else. `activeDevopsRuns` still has no exported reset (ports have
  `resetPortAllocator`), so a case that needs a *foreign* active run fabricates one and its
  `afterEach` forgets it — that gap is real and is a separate fix in `devops-session.ts`,
  but it was **not** the cause of the evening's failures: `devops-run.test.ts` ran first in
  every log, so no predecessor existed to pollute the registry.
- These cases bind **real** ports from a compile-time window (`PORT_RANGE_START = 5100`,
  `PORT_RANGE_END = 5299`), which is why one can go red for reasons that have nothing to do
  with the code under test. Three runs of one committed tree gave three different answers.
  The cause was measured, not guessed: two **orphaned listeners** (`ppid = 1`, `cmdline` a
  snippet from an older revision of this very file) were still bound to 5101 and 5103 before
  the run started, so `allocateDevPort` moved on, `DEV_SERVER.sh` never bound the port the
  row recorded, and `started.txt` stayed empty (`expected '' to be '5102'`).
- Both port-heavy files now register every child and every listener they create, wait for
  the `exit` event — a signal without the wait does not release the port in time for the
  next case — kill dev-server children recorded through `.dev-server.pid` before removing
  temp roots, and assert in `afterEach` that no port which was free when the module started
  is still occupied. The gate is not decorative: with the drains switched off and one child
  left running it fails with `expected [ 5103 ] to deeply equal []`. Its price is that an
  external squatter can also redden it, so check `ss -ltnp` and `/proc/<pid>/cmdline` before
  believing a source regression, and re-run the file alone.
  Two rules for anyone extending these cases: an ordering assumption needs at least **two**
  `await allocateDevPort` calls, because a fresh allocator answers the first one from a
  macrotask — `nextPort` resolves its probe promise only on the next tick; and where a case
  only needs "some busy port", bind on 0 and read the port back, as `foreign.listen(0, …)`
  already does.
- The range is now split per process: `portWindowForPid(pid)` gives
  `5100 + (pid % 8) * 25`, 25 ports wide, ceiling 5299 — eight windows tile the managed range
  exactly, and `assertManagedTiling` fails at module load if that arithmetic is ever broken.
  `allocateDevPort` scans only the active window. `ISSUE_RESOLVER_PORT_RANGE_START`/`_END`
  override it (both bounds, digits only, `end >= start`); a declared but unparsable pair is
  rejected **loudly** with `console.error`, because a silent fallback changes the allocation
  strategy without telling anyone, and the chosen window plus its slot are printed once per
  process (suppressed under vitest).
- The window is a reduction in probability, not isolation. Measured: two processes with equal
  `pid % 8` get the same window (sequential spawns step pids by ~7, so residues walk 0, 7, 6,
  5 … and collide again at a multiple of 8 — 12 processes, 4 shared windows), and inside one
  window two processes hand out the **same** port while nothing is listening on it: 7 out of 7
  same-slot cases returned an identical port, and only after a real bind did the next process
  move to the neighbour. `portOwner` is one process's memory (`port-allocator.ts`), and
  `isDevPortFree` is only true in the gap between the probe and the bind, so the interval
  between `allocateDevPort` and the first bind remains the collision zone — minutes in the
  DevOps path, where the port is recorded (`devops-run.ts`) long before `DEV_SERVER.sh` runs.
  Holding the port with a keep-alive listener was rejected: the dev server binds
  `0.0.0.0:PORT`, so the holder would guarantee `EADDRINUSE` for the launch it protects. The
  cheap fix, taken: the callers pass the claims other tasks already hold.
  `listClaimedDevPorts(db, excludeIssueId)` (`repositories/dev-ports.repo.ts`) reads
  `issues.dev_server_port` for every other issue, and `allocateDevPort`/`reserveDevPort` take it
  as `claimedPorts` — the allocator still reads no database, the caller supplies the set. The
  current issue is excluded on purpose: a task must be able to restart on the port it already
  holds, and `reserveDevPort` refuses another task's claim for the same reason allocation skips
  it. Measured on the committed tree, as two shapes rather than one number: staggered starts
  (claimed, not yet bound) went **7 of 7 collisions → 0 of 7**; simultaneous starts are
  unchanged, because both read the claim set before either writes — the 2/7 versus 4/7 spread
  between runs is scheduler noise, not an effect. So the remaining hole is exactly the
  concurrent-read instant, not the whole probe-to-bind interval.
  A claim also has no owner and no expiry: the failure path now releases it, but any future
  early return between the claim write and the bind re-opens the leak, and the exhaustion
  message would still call such a row «у активных задач». The structural close, proposed and
  deliberately not implemented in this wave: a unique index on `issues(dev_server_port)`
  (SQLite allows many NULLs, and the live table has no duplicate claims), making the claim
  write itself the mutual exclusion — allocation becomes claim-or-retry, which also closes the
  concurrent-read instant. It changes write semantics on a live table, so it needs its own
  change and its own rehearsal. A softer variant — store the claiming pid and drop claims whose
  process is gone — needs a new column, so it is not the cheaper option it looks like, and it
  would still need the leak fix: a claim written with `dev_server_pid = NULL` has no liveness to
  check. Keep the two defects apart: the index closes the **race** (double allocation from one
  concurrent read), while an abandoned claim is a **leak** — the index does not delete the row,
  so a leaked claim would hold its slot in the 25-port window forever. The leak is closed on the
  failure paths, conditioned on `dev_server_pid IS NULL` so a live server never loses its pair.
- Two deliberate asymmetries: `PORT_RANGE_LABEL` stays the whole managed range, because its
  only consumer is `prompts/devops.md`, which tells the upstream agent to pick a port *outside*
  what the allocator owns — narrowing it to 25 would authorise occupying seven neighbouring
  windows; and `reserveDevPort` does not check the window, because a task's saved port must
  survive a restart, otherwise its dev-server URL changes on every boot.
- Price: capacity drops from 200 to 25 live dev servers per process, and 25 counts *live*
  servers, not concurrent runs — a port is held until the task is deleted or stopped. On the
  deployment measured here one port is in use. The exhaustion error names everything needed to
  act: window, slot, managed range, and how much of it is ours versus occupied from outside.
- Git has two timeouts, not one. `GIT_CLONE_TIMEOUT_MS` (30 min) covers the transfers in
  `prepareRepos` — `clone --bare`, `fetch --prune`, `clone --branch`, `pull --ff-only`;
  `GIT_TIMEOUT_MS` (300 s) covers everything else: the `push` that publishes an MR, change
  digests, `remote set-url`, `config`, the dependency install. Raising the shared default was
  rejected: it would hold a hung `push` or a wedged `npm ci` open for half an hour just to buy
  one repository the time it needs to clone. `createGitContext` carries both numbers and
  exposes `ctx.transfer(args, cwd)` beside `ctx.git(args, cwd)`; both go through one internal
  `run`, so the only difference is the limit and the variable named in the error — and that
  name is part of the contract: a `clone --bare` answering `увеличить таймаут: GIT_TIMEOUT_MS`
  sends the operator to a knob that does not affect it. Measured on the link at the time:
  `github.com/bitwarden/clients` reached 9 % / 82 MiB in 75 s (~1 MB/s), i.e. 14–25 minutes end
  to end — 30 minutes fits, the old 5 minutes failed twice. If the link degrades further the
  next step is `--filter=blob:none`, not another timeout.
- The heartbeat lives in `prepareRepos` and in `installDependencies`, not in
  `applyRepositories`: the apply already touches
  its marker on every progress event, so re-emitting `running` reuses that path instead of
  adding a second timer to the file that owns the row, and every other caller of `git.prepare`
  stays honest. 20 s (`SESSION_HEARTBEAT_MS`) against a 120 s window (`SESSION_STALE_MS`) is
  six beats per expiry, so a single lost beat cannot open the busy gate mid-clone — and the
  regression it prevents is silent: the gate opens, a second edit is allowed into the same
  workspace, and the repository is cloned twice.
  The install takes the same optional reporter for the same reason: one `npm ci` may run to
  `GIT_TIMEOUT_MS` (300 s), longer than the window, so a marker left untouched from the end of
  the transfer to the end of the install reads as orphaned while a clone is still being paid
  for. `installDependencies` has no progress of its own to emit, so the reporter is the whole
  mechanism — dropping the argument at the call site is the bug this note exists for.
  `backend/test/git-transfer-heartbeat.test.ts` pins both halves (with the heartbeat
  `isSessionStale` stays false while `updated_at` moves every beat; without it the same wait
  goes stale) and the install pair beside them.
- A `409 unknown_branch` says the remote has no such branch. The server's own list comes from
  `repository_branches`, which only `POST /repositories/branches` fills, so an operator has to
  generate branches (and, for a new URL, run DevOps) before the row can be submitted —
  `git ls-remote` never runs on its own. The modal now re-reads the list itself on exactly this
  code (`GET /repositories/:id/branches` answers from a live `resolveOne`, not from the table),
  and says how many of the attempted rows came back: `loadBranches` resolves to a boolean and
  `reloadBranches` returns `{ attempted, loaded }`, because counting attempts and printing
  "branches re-read" would promise a refresh that a 404 (registry row deleted) or a 502 (git
  unreachable) never delivered.
- Rehearsing the route through the HTTP API needs the subject created with
  `run_immediately: false`: `POST /issues` starts the pipeline unless told otherwise, and a
  draft that reached a running iteration is `busy` by the gate above. `repository_url` is
  validated as a URL, so a local bare repository is reachable as `file:///…`.
- Deferred on purpose, still only in the working tree after this wave — named here so a
  reader of `HEAD` does not debug fixed things: the terminal-iteration guard in
  `run-issue-iteration.ts` (`isIterationTerminal` early return, which stops an abort
  during preparation from resurrecting a `cancelled` iteration) belongs to the resume wave
  and lands with it; the repository-editing wave committed only the ordering
  fix (`markIterationRunning` before the dev-server restart) that removes the stale
  `pending` these guards used to paper over.
- `stopDevServerProcess` refuses any `pid` that is not a positive integer *before* it
  looks at the cwd. `issues.dev_server_pid` is written from a spawn result, but it is read
  back after a restart and can arrive as `0` from a dirty row, and the stop path signals
  the process group (`kill(-pid)`, then `kill(pid)`) - a `0` there is a SIGTERM/SIGKILL to
  the backend's own group. The same `pid <= 0` rule guards `isProcessAlive`; the two
  together mean a process id is only ever dereferenced when it is positive.
- `reconcileInterruptedRuns` also clears `issues.dev_server_pid` and `dev_server_port`
  for every issue whose stored pid is not alive (`isProcessAlive`, the zombie-aware form),
  because a container restart kills `ng serve` without touching the row: the pair then
  survives forever, `allocateDevPort` treats the issue as still holding its port, and the
  task header renders a chip for a port nobody listens on (observed live: pid 138526,
  port 5101, no listener). The reset belongs here and not on the read path - the columns
  are also read directly by `repos-apply.ts`, `iteration-dev-server.ts` and `devops-run.ts`,
  so a `mapper.ts` filter would fix only what the UI sees while decisions keep using the
  dead pid. `updated_at` is deliberately not bumped: it marks task progress, and a row
  that only lost a leftover process should not reorder the task list.
- The read path normalizes the same pair: `toIssue` computes one `devServerAlive`
  predicate and nulls `dev_server_port` together with `dev_server_pid`, so a GET/PUT can
  never report a live port with a dead process - the task list badge is gated on the port
  alone (`TaskCard.tsx:56`), so a pid-only filter would fix the detail panel and keep the
  list lying. The two normalizations are not redundant: the projection hides the stale
  pair from clients, only the boot sweep frees the number for `allocateDevPort`, because
  the allocator reads the column, not the API.
- `remoteBranchState` answers `exists | missing | unknown`, and only `missing` refuses
  the write. Failing open on a network timeout is a choice: refusing to edit because a
  git host hiccuped is worse than a clone error that lands in the apply's own `step_run`,
  where the human sees it.
- Changing `base_branch` does not re-run `installDependencies`. `git/install.ts` skips a
  directory that already has `node_modules`, so the call would be a no-op today; the
  known cost is a branch that needs different dependencies until something else triggers
  an install. Deleting `RUN_INSTRUCTIONS.md` on a branch change is not done either: the
  cache is keyed by repository, not by branch, so after a switch the DevOps agent can be
  handed instructions describing the previous state until it regenerates them for this
  repository.
- `200` from `PUT /issues/:id/repositories` means the row set is stored, not that the
  workspace is prepared. Cloning, installing and the DevOps run are background work and
  report through `step_status`/`workspace_progress`; a failure there never rewrites the
  response or the issue status.
- The devops run summary stays silent about a dev server it did not own: when the entry
  point is not among the repositories of this run but its stored port still answers,
  `ensureEntryDevServer` returns no note. Naming it "not started" in a `success` run
  would report a live server as broken on every edit that did not touch it. When the
  port does not answer, the note says the entry "не участвовала в этом прогоне" rather
  than claiming it was excluded from the build.

- Run instructions are a cache with three consumers: the later steps read
  `RUN_INSTRUCTIONS.md` in the clone, the human edits that text by hand, and the
  DevOps agent reuses it as its own starting point for the next task on the same
  repository. The cache **does** skip the agent on the preparation path:
  `prepare-workspace/instructions.ts` returns early for a bootstrap-enabled row whose status
  is `generated` and whose clone holds `RUN_INSTRUCTIONS.md`. `{{CACHED_INSTRUCTIONS}}` is
  passed when the repository is *not* cached, and on the edit/manual path (`runDevopsAgent`),
  which never consults the gate — there the agent verifies and updates its own notes instead
  of re-deriving the setup. The start script `DEV_SERVER.sh` is deliberately *not* part of the cache
  — every run produces it, because it lives on the disk of one clone:
  `startRepoDevServer` answers `null` without the file and the allocated port
  stays unbound, which is how a cached repo used to arrive at the `test` step
  with no server at all. When that still happens the devops step keeps
  `success` but its summary and `feedback` name the missing script; the earlier
  canned «DevOps completed during workspace preparation» made a skipped step
  look like finished work.
- The test account is a per-repository, human-owned value
  (`repositories.test_credentials`, written through
  `PUT /repositories/:id/credentials`). Agents only read it: it reaches the
  `resolve` (solo and staged, workers included), `devops` and `test` prompts as
  `{{CREDENTIALS}}`, so the implementer can drive the real UI and the tester logs
  into the real stand instead of inventing a mock backend, and every prompt that
  receives it forbids copying
  the password or token into the step result, the narrative, a screenshot, the
  report or `RUN_INSTRUCTIONS.md`/`WORKSPACE_INSTRUCTIONS.md`. An empty value is
  not "try harder": with an account the tester must log in and verify against
  the real stand, and a mock is then not an option; without one a mock or stub
  server is allowed but has to be declared in `summary`, its dependent scenarios
  named, and findings that only the mock could produce stay at `low`/`info`.
  When nothing else can judge the change, the verdict is `blocked`. Empty string
  clears the field to `NULL`, so removing an account never leaves a stale secret
  behind.
- `review` is deliberately not on that list: the step runs no code and no
  browser (see the tool gate below), so an account there is a secret with no
  use.
- The `test` step drives the browser through `agent-browser`, not a harness the
  agent writes for itself: the CLI ships in the image and carries its own guide
  (`agent-browser skills get core`), while a hand-rolled Puppeteer/Playwright
  script pays a browser cold start on every attempt. That, plus the old 25 s
  default action timeout, is what turned a test round into 30 minutes: 65 tool
  calls, 48 of them `bash`, median 21.7 s. The prompt now pins
  `AGENT_BROWSER_DEFAULT_TIMEOUT=10000` and treats a missing element as a finding
  after two attempts instead of a retry loop. Batching matters as much as the
  driver: with the CLI in place the tool time fell from 18.4 min to 3.1 min, but
  the step still ran 25 minutes because 148 tool calls each cost a model turn
  (~8.5 s) — so the prompt now requires one `agent-browser batch` invocation per
  scenario (JSON array of commands on stdin) instead of one command per turn. Prompts are read through an
  mtime-keyed cache (`prompts/loader.ts`), so a prompt edit lands on the next
  step without a backend restart.
- `review` must not execute anything, and the rule is a tool gate, not a prompt
  sentence. Observed: reviews ran `npx vitest run` (the whole suite, twice),
  `npx vite build`, `npx tsc --noEmit`, `npx eslint` — rounds of 682 s and
  344 s on one issue, `pnpm exec eslint` on another — while the prompt said
  "code-only, no runtime" and "you have no execution". A model trusts the tool
  it has over a sentence in a long prompt, so `readOnlyStep`
  (`pi/tool-policy.ts`) marks `review` and `sessionArgs` (`pi/rpc-spawn.ts`)
  spawns that session with `--extension …/pi/read-only-extension.ts`. The
  extension answers `{block: true, reason}` on `tool_call` when a `bash`
  command's first word is a package manager, runtime, build/lint/test runner,
  container, network fetch, or a mutating `git` subcommand (`sed -i`,
  `find -exec` included), and for `ast_grep_replace` and any browser-driving
  tool (`agent-browser`, `chrome_devtools`, `playwright`, `puppeteer`).
  `codemode` is not a hole: a nested `tools.bash(...)` is a real `tool_call`
  with `parentToolCallId`, so the same handler blocks it and the script fails
  with the reason (`docs/codemode.md`: a blocked call rejects). Verified live,
  not assumed: a `--print` session with the extension got a blocked
  `tools.bash` inside `codemode`, a blocked direct `bash`, a working `ls`, and
  no file written.`write`/`edit` stay open:
  `.issue-step-result.json` and `iterations/<n>/.review.md` are the deliverable,
  and blocking them would trade a slow round for a failed one. Inspection stays
  open — `git status|diff|log|show|blame`, `cat|grep|sed -n|find|ls|wc|jq` —
  because the reviewer reads the whole file, not just the hunk. The ways around
  a first-word check are closed too, each found by probing the matcher rather
  than by argument: running a file (`./scripts/check.sh` — a path head whose
  name is neither an inspector nor a linter is a script), command substitution
  (`$(…)`, backticks, `<(`), redirection into anything but `/dev/null` or
  `/tmp` (`>`, `>>` — the tree must come out unchanged, scratch does not),
  and git config injection (`-c`,
  `--config-env`, `--exec-path`, a `!` argument, which turn `git` into an
  arbitrary runner). Text inside single quotes is stripped before the
  substitution test and both quote kinds before the redirect test, so
  `grep -n ">" src/app.ts` still passes. Segments are split on `;` `|` `&&`
  `||` only **outside** quotes: quoting was not cosmetic in practice — six
  blocks across two live reviews produced five false positives, because a
  `grep -E "membershipMessages|utils/words"` alternation was cut at the pipe
  and `utils/words` parsed as a script to run, while `rg -n 'rm -rf|rm -r'`
  was read as `rm`. A command whose every target sits in `/tmp` or `/dev/null`
  passes for the same reason (`tee /tmp/tsc.out` captures compiler output) —
  the rule is about the working tree, not about syscalls. Static analysis is the one execution
  the step keeps, since a linter finds defects reading cannot: `eslint`,
  `stylelint`, `prettier --check`, `biome check`, `dprint check`, `ruff`,
  `mypy`, `shellcheck`, `tsc --noEmit` run directly or through `npx` /
  `pnpm exec`, while `--fix`/`--write`/`fmt` stay blocked so the review cannot
  rewrite the code it judges (`--fix-dry-run` passes — it writes nothing). The
  allowance resolves by target, not by runner: `npx eslint` passes because
  `eslint` is the target, `npx vitest` does not; `tsc` passes only with
  `--noEmit`, since an emitting build is a build. `npm run <script>` is not
  accepted at all: a script name proves nothing about what the script runs, so
  `lint` naming a suite would have been a hole — call the binary instead. A
  missing extension file is not a warning but a refusal: `sessionArgs` throws
  `read-only step has no guard extension` and the step fails visibly, because a
  gate that degrades to a log line is a gate that silently disappears. A
  blocked call returns its reason to the agent, so it names the scenario for
  the `test` step instead of retrying; the prompt repeats the ban list for
  planning, but a rule that costs ten minutes to break cannot live there alone.
  The standards half of the review is a prompt fragment of its own
  (`prompts/review-standards.md`, wired through `review`'s `STEP_FRAGMENTS`):
  two passes, spec then standards; the repository's own rule files named as the
  source (`CODING_STANDARDS.md`, `CONTRIBUTING.md`, `AGENTS.md`, `docs/`,
  `REVIEW-EXCEPTIONS.md`); machine-enforced rules excluded, since the linters
  already report them; and the twelve smell names as a judgement vocabulary with
  a ceiling of `minor`. The ceiling is the point: `blockingFindings`
  (`shared/src/workflow.ts:92`) sends the change back only on `critical`/`major`,
  so a standards campaign graded upwards would buy rounds that teach the author
  nothing — the fragment says a style observation leaves the verdict a `pass`,
  and the extra-key warning keeps a malformed finding from turning the whole
  list blocking (`shared/src/step-result.ts:333`).
- Every step spawns with `--no-skills` plus one `--skill` per entry of
  `STEP_SKILLS` (`backend/src/pi/tool-policy.ts`): refine 6, resolve 10, review 3,
  test 5, report 2, pr 0, devops 1. The inventory is why: pi advertises every
  discovered skill in the system prompt — 25 skills, ~10.5 KB, in *every*
  session, including the ones that never open one (review 0 of 42 sessions,
  report 0 of 27, over the whole pipeline history; even `refine`, whose prompt
  names its skill outright, is read in 12 of 43). `skills: []` still emits
  `--no-skills`: a step without an allowlist must not silently inherit the
  machine's set. Undefined keeps discovery, for runs outside the pipeline.
  Two rules keep the table honest. A skill a prompt names must be in that step's
  allowlist — `backend/test/step-skills.test.ts` reads the step's prompt files
  and fails on any `the "x" skill` or `skill("x")` mention outside it. A skill
  in the allowlist must also have a routing line:
  `backend/src/workflow/prompts/skill-routing.ts` holds a `when to call it`
  trigger per skill, rendered **before the step body** as
  `- \`skill(ID)\` — the trigger`, and `backend/test/skill-routing.test.ts`
  fails on a skill without a trigger or a trigger for a skill nobody loads. The
  reason is a measurement, not a hunch: the descriptions pi advertises are
  written for a human asking ("Use when the user says diagnose this"), so in a
  step — where the failure is a red test, not a request — the condition never
  matches and the line is dead weight. Routing is the one place where the
  step's own situation is named, it costs ~10 short lines per step, and it
  duplicates no advice: the file is still the only source when the agent opens
  it. It is a schedule, not doctrine.
- Pi has no `skill` tool: it lists skills as name + description + a file path and
  says "read it when the task matches". Measured over 451 sessions, 16 % opened
  a skill file, and in 61 % of those the human had named the skill; the
  `refine` reinforce was read in 12 of 43 sessions even though its prompt names
  it. So the missing piece arrives as an extension
  (`~/.pi/agent/extensions/skill-tool.ts`, outside this repository because it
  serves every pi session): it registers `skill({ id })`, the shape OpenCode
  (Kilo's parent) gives its skills and Claude Code has as `Skill`. Its
  description enumerates the allowed skills, an id the user named counts as
  valid, the answer carries the skill's directory so relative references
  resolve, and a skill already loaded is not pasted twice. The pipeline bounds
  it exactly as it bounds `--skill`: `skillAllowList` (`pi/rpc-spawn.ts`) turns
  the step's own paths into `PI_SKILL_ALLOW`, so resolve advertises its ten and
  `pr`, with an empty set, advertises none. The allowlist is enforced, not
  advertised: while it is set, the extension blocks any tool call whose
  arguments name `…/skills/<id>/` for an id off the list. Without that, a step
  that wanted a skill it was not given could just `read` the file — one did
  (`sed -n 1,80p …/skills/issue-resolver-ops/SKILL.md` in a resolve session). The probe that decided it matters:
  with the tool present but the skill unnamed a fresh session still called
  `bash`/`read` and not `skill`; with the skill named in the sentence it called
  `skill({"id":"clean-code"})` — matching the one path a human actually uses,
  naming the skill. And a rule is not a
  skill: `tdd` is allowlisted as the method *and* injected as
  `prompts/resolve-tdd.md` as the obligation, because a lazily-read skill is
  obeyed in 9% of sessions and "tests are the spec" cannot be optional. The
  asymmetry with the guard extension is deliberate: a missing skill directory
  degrades a step, a missing guard refuses to spawn.
- The pi-lens tools (`symbol_search`, `module_report`, `read_symbol`,
  `lsp_navigation`, `lens_diagnostics`, `ast_grep_*`) were in every step session
  all along, and across 263 pipeline sessions they were called **zero** times,
  against 12,148 `bash` calls — a `grep`/`read` workflow where the lenses answer
  in one call. The reason is placement, not value: the only description of those
  tools lived in the `pi-lens-*` skills, and a skill is a file nobody opens (the
  same 9%). So the rule went where the codemode directive already works — the
  always-injected `prompts/lens.md` fragment, wired for refine, resolve, review
  and test: name → `symbol_search` → `read_symbol`; no name → `project_report`
  → `module_report`; callers → `lsp_navigation`; after multi-file edits →
  `lens_diagnostics` on the touched batch before the build. The two pi-lens
  skills stay allowlisted as the parameter tables to read when a call comes back
  empty, which is the division of labour between a rule and a reference: the
  rule is injected, the table is optional. Their directories sit in the pi
  package, not in `~/.agents/skills`, so `SKILL_PATHS` overrides the root.
- `codemode` is offered to every step through the shared `capabilities.md`
  fragment (`withSharedFragments`), together with the rule to prefer it over a pile
  of single calls. Observed reason: across nine sessions of one issue the step
  agents made ~800 tool calls and used `codemode` zero times — a test round spent
  148 turns on one `bash` command each, and it is the turn count, not the command
  time, that costs the half hour. The fragment also names the limits: no timers, no
  network of its own, and a plain tool stays right for a single call. Placement
  matters and is deliberate: the shared fragments are appended *after* the step
  body, so in a `test` prompt the mechanics sit at 80% of 14.3k characters with the
  memory rules behind them. The decision itself therefore also rides in
  `STEP_SYSTEM_APPEND`/`DEVOPS_SYSTEM_APPEND` (`--append-system-prompt`), where it is
  read before the task and cannot be buried by a long step body. Two sentences with
  different jobs — directive at the top, mechanics at the end — not the same text
  pasted twice. Fragments come in three tiers and `withSharedFragments(prompt,
  extra, values)` appends `extra` first so the shared rules stay last:
  `SHARED_FRAGMENTS` (every step and every stage role), step fragments
  (`STEP_FRAGMENTS`: `severity.md` for review and test, `review-standards.md`
  for review, `resolve-tdd.md` for resolve, `lens.md` for the four steps that
  read code — a severity ladder is not resolve's job, and a review has no test
  to write) and stage fragments (`stage-outcome.md` — the stage roles that
  write one). A rule with two homes drifts; a rule with one home needs no copy.
- Jira uses API v2: v3 breaks on Server with 404.
- Bitbucket auth: Bearer for a PAT, Basic for an app password.
- Bitbucket Server (8.x) PR review comments are read from
  `/pull-requests/{id}/activities`, and three details of that payload are easy to
  get wrong, each with a silent failure mode
  (`backend/src/pr/bitbucket-server-mr.ts`):
  1. A comment activity is `action: "COMMENTED"`, not `"COMMENT"` — a filter on
     the latter drops every comment and the review reads as empty, which looks
     exactly like a clean review. `OPENED`, `RESCOPED`, `APPROVED`, `MERGED` in the
     same feed are PR history and must stay out.
  2. The diff attachment is `commentAnchor` on the **activity**
     (`{path, line, lineType, fileType}`), not `anchors.line` or a flat `anchor`
     on the comment; without it every comment loses its file and line.
  3. Replies are nested in `comment.comments` (one level, inherited anchor), so
     walking only the top-level feed loses the answers — often the part that
     says a defect is still there.
  The author is `comment.author.displayName` when present, else `author.name`.
- The Bitbucket **project** id and the pull-request id are different numbers on
  the same wire: `GET /rest/api/1.0/projects/KOS` answers `id: 2859` for project
  `KOS` (`KVADRA OS`). A number scraped out of a `409 DuplicatePullRequest`
  body (`existingPullRequest.id`, `pullRequestId`) is therefore not necessarily
  a PR id, and publishing it built `.../pull-requests/2859` in `result.json`,
  which then 404'd every later review-comment fetch for that task. The scrape is
  only used after a `GET` of that PR confirms it exists.
- `?direction=OUTGOING&at=refs/heads/<base>&state=OPEN` on the PR list answers
  `200` with an **empty page** on Server 8 while the unfiltered `?state=OPEN`
  list holds the PR (measured on b.yadro.com). Because "empty page" and "no PR
  yet" are indistinguishable, an open PR was never found and the engine created
  a duplicate. The Server lookup therefore lists `state=OPEN` (paged through
  `collectPagedValues`) and matches `fromRef.id` + `toRef.id` on the client, as
  the Cloud path already did. A failure to list must stay non-fatal: returning
  `null` lets the caller try to create, which is what the pre-existing fallback
  assumed.
- An empty repository (no commits) is a state, not an error: the remote listing
  returns zero branches, so `RepoInfo.defaultBranch` is `''` and
  `SavedRepo.defaultBranch` is `NULL`. Bitbucket Server answers
  `/branches/default` with `204` and an empty body — `response.json()` on that
  throws `Unexpected end of JSON input` and used to make such a repo impossible
  to add; every remote branch read now goes through `readJson`/`fetchBranchList`,
  which return `null` for empty or non-JSON bodies. A declared default branch is
  only trusted when the branch list is unavailable: a successfully read empty
  list wins over it. Such a repo can be registered and shown (the UI marks
  «нет веток — пустой репозиторий»), but a task needs a real base branch, and
  the write-access probe is skipped because there is no start point to create a
  test branch from.

## 10. Tooling notes

- `bin/pw-browsers.sh <repo>` makes Playwright work for an arbitrary repo: it
  tries the repo's own Playwright first and only then installs the matching
  chromium. A repo that pins none (a CSS/docs package with `node:test`) does not
  need one installed into its manifest: the image's own Playwright is on `PATH`
  (`playwright screenshot`), importable via
  `NODE_PATH=/opt/bun/install/global/node_modules`, and resolves browsers from
  `/opt/ms-playwright`. The substitution ban applies to a *different version of
  the repo's own* Playwright, not to a repo that has none.
- The retry `feedback` carries the failed step's `findings`, not only its
  `summary` (`previousAttemptFeedback` in `workflow/prompts/feedback.ts`). The next
  `resolve` overwrites `.issue-step-result.json`, so without that list a later
  `test` round can only recover the previous defects by reading
  `iterations/<n>/.test.md` — a whole agent turn spent rebuilding what the
  engine already had.
- `{{VERIFICATION_MODE}}` in the test prompt is a function of the attempt
  number, not a static paragraph: on attempt 1 the matrix is the full sweep, on
  later rounds the previous findings and the paths they name come first. The
  number lives in `attemptLimitBlock`/`verificationModeBlock`, so
  `MAX_PIPELINE_ATTEMPTS` never appears as a literal in markdown.
- `bin/embed-screenshots.mjs` is idempotent and exits 1 when placeholders or a
  screenshot file survive — the caller turns that into a warning, not a failure.
- `blocked → needs_input` is **refine's alone** (`resolveStepReport` normalizes any
  other step's `blocked` to `failed`). The reason is a specific dead end: a
  `blocked` *result* means the agent finished, so there is no live session and no
  `extension_ui_request` — the old step-agnostic mapping parked the iteration in
  `needs_input` with **no question event**, and the UI had nothing to render or
  answer (issue `8d8b82c6`, review parked 40 min). Only refine asks the user; a
  review/test/devops blocker is a `critical` finding that routes back to
  `resolve`, not a human park. When refine *does* park (a `blocked` result),
  `parkNeedsInput` in `iteration/runner.ts` emits a `question` event carrying the
  `summary`, and answering it resumes via `iteration-resume.ts` (re-run from the
  parked refine with the answer as feedback). The `question` tool is gated to
  interactive refine in `pi/extensions/question.ts` (`PI_SKILL_ALLOW` unset or
  contains `refine`, and never `PI_REFINE_AUTONOMOUS=1`), so a non-refine agent
  cannot ask live either.
- After refine the pipeline never waits for a human — the user walks away during
  grilling and expects the task to finish on its own. Three rules enforce it in
  `nextStepDecision` (`shared/src/workflow.ts`): (1) budget exhaustion
  (`attempt + 1 > MAX_PIPELINE_ATTEMPTS`) is terminal `iteration_failed`, not the
  old `needs_input(max_attempts)` park — the `needs_input` transition kind was
  removed entirely; (2) a blocking finding of `kind: 'plan'` routes to a `replan`
  transition (back to refine), bounded by the same attempt budget; (3) a blocking
  finding of `kind: 'decision'` is terminal `iteration_failed` — an irreversible
  choice the code cannot settle is diagnosed, not guessed and not asked.
  `FindingKind` (`defect`/`plan`/`decision`) lives in `shared/src/status.ts`;
  `defect` is the default and still routes to `resolve`.
- A `replan` runs refine in **autonomous mode**: `runner.ts` sets
  `refineAutonomous`, `step-execution.ts` spawns with `round: roundStep(step) &&
  !autonomous` and `PI_REFINE_AUTONOMOUS=1` (read by `question.ts`), and
  `step-prompt.ts` prepends an `AUTONOMOUS RE-PLAN` block telling the agent to
  revise `plan.md` from the blocking findings without asking and to record its
  choices in the report's `decisions` array. The first refine stays interactive
  (`refineAutonomous` starts false, read-and-reset before each refine run). The
  refine self-retry (3) and pipeline-attempt (5) budgets are deliberately
  unchanged — a replan consumes a pipeline attempt, it is not a new multiplier.
- `pr` reuses the checked-out branch when it is already a feature branch
  (`workspace.branch.startsWith('feature/')` in `pr-publish.ts`) instead of
  always deriving `featureBranchName(title, id)`. The old behaviour invented a
  second branch name from the issue id on a continuation run, force-pushed a new
  branch and opened a second MR while the first stayed open (issue `8d8b82c6`).
  `workspace.branch` is the prepared/checked-out branch — resolve leaves the tree
  uncommitted and never switches branches — so no extra git call is needed. The
  MR base still comes from `base_branch`; a task whose `base_branch` is itself a
  feature branch is a separate data concern this does not redesign.
- Two autonomy holes the first cut left, both closed: (1) `resolveStepReport`
  exempted refine from the `blocked → failed` normalization unconditionally, so
  an **autonomous** re-plan that returned `blocked` still parked `needs_input`
  with the question tool disabled — a silent wait after the human left. The
  exemption is now interactive-refine-only (`step !== refine || input.autonomous`),
  and `step-cycle.ts` threads `autonomous` into `resolveStepReport`; an autonomous
  refine `blocked` becomes `failed` and routes terminally. (2) `runner.ts` read
  `refineAutonomous` and reset it to false in the same breath, so a refine
  self-retry or gate-retry after a replan ran **interactive** again (round/question
  re-enabled) and could ask the user. The flag is now sticky for the refine step
  (`if (step !== refine) refineAutonomous = false`) and clears only when the
  pipeline leaves refine. Prose alone ("do not report blocked") never enforced
  either — the gate is the normalization and the sticky flag.
- Autonomous `decisions` reach the human through the narrative, not the JSON: the
  report step (`report-run/`) reads `iterations/<n>/.<step>.md` and the repo, while
  `.issue-step-result.json` is overwritten by the next step. `output-contract.md`
  therefore tells every step to write its `decisions` into its narrative too;
  otherwise the report's "surface every autonomous decision" promise had no
  source to read.

## 11. Step children (subagents)

A step agent can delegate to a child through the vendored `subagent` extension.
The engine owns the roster: `pi/child-agents.ts` writes `.pi/agents/*.md` into the
workspace before the step spawns, and `stepAgentEnv` sets
`PI_SUBAGENT_SCOPE=project`. Project scope loads no user-scope agents at all, so a
step sees exactly its own children. That is what makes the read-only guarantee
structural rather than prose: `worker` is *absent* from a review step, not
forbidden by an instruction the model could ignore.

**Lyric in `prompts/`, policy in code.** A child's body lives in
`prompts/child-<name>.md` and the shared tail in `prompts/child-return-rules.md`,
read through the same loader as every other prompt. `child-agents.ts` keeps only
what is not prose: the name, the routing description, `tools`/`excludeTools`, and
which step gets which child. The split is deliberate in both directions — bodies
were first written as TypeScript string constants, which put prompt text outside
the one directory where all prompt text lives and made it invisible to anyone
editing prompts; and the toolset must not move into markdown, because it is the
same policy `readOnlyStep` enforces and has to travel with that code.

The generated file is neither a copy nor a symlink: `renderChild` composes
frontmatter from the policy and the body from the prompt file, and writes a plain
file only when the content differs. `readPromptAsync` exists because the loader's
synchronous reader would put blocking I/O back on the step spawn path — the same
mistake that made timing-sensitive tests fail elsewhere in this section.

**The roster is replaced, not accumulated.** Every step writes into the same
`.pi/agents/` directory, so writing only the current step's files would leave the
previous step's children discoverable — a `worker.md` written during `resolve`
survived into `review` and quietly voided the guarantee above. `writeChildAgents`
therefore deletes every `.md` it does not own for this step before writing. The
regression test runs two steps in sequence and asserts on the directory, not on
the in-memory list: the list was correct while the directory was wrong.

The roster per step: `viewer` everywhere; `recon` for refine, pr and report;
`worker` for resolve, test and devops; `standards` and `spec` for review.

**A child does not inherit the parent's guards.** The read-only enforcement in
`read-only-extension.ts` is loaded into the parent process with `--extension`;
children never load it. Tool policy is therefore the only enforcement a child
has, and `READ_ONLY_CHILD_EXCLUDES` must remove everything the guard would have
blocked: `bash`, `powershell`, `write`, `edit`, `ast_grep_replace`,
`agent-browser`, and `mcp__chrome_devtools__*`. Browser MCP is easy to miss — it
is a tool like any other, and without the exclusion a review child can navigate
and evaluate JS. `memory_write`, `memory_forget`, `memory_restore` and
`scratchpad` are removed for the same reason: shared state a reviewer must not
rewrite. `pi_lens_activate_tools` is removed because it can dynamically activate
`ast_grep_replace`, and whether `--exclude-tools` catches dynamic activation is
unverified.

`tools: +grep,+find,+ls` uses the additive form deliberately. Plain names replace
the whole tool selection, which would drop pi-lens; grep/find/ls are not in pi's
default selection, so they have to be added by name.

**A failed roster write is fatal exactly when it leaves a stale child.**
`prepareChildAgents` catches the write error and then asks what is actually on
disk: if any `.md` outside the current step's roster remains, it throws and the
step never spawns; if the directory is absent or unreadable there is nothing to
discover, so it logs and the step runs without children.

The first version tolerated every failure, and that was wrong: the same write is
what *removes* the previous step's children, so a failed write could leave a
writing `worker.md` in place for a review step and make the structural guarantee
silently false. Making every failure fatal was wrong in the other direction — it
failed 84 tests whose fake `/workspaces/…` paths cannot be created on the host,
where no stale child exists either. The hazard is the surviving foreign child,
not the failed write, so that is what the check tests.

**`PI_SUBAGENT_SCOPE` is a ceiling, not a default.** The extension resolves the
scope as `env ?? params.agentScope ?? 'user'`, so a step cannot widen its own
roster by passing `agentScope: "user"` and reaching the dotfiles `worker`. With
the env unset, interactive use keeps the argument's freedom.

It is **async and idempotent**, and that is load-bearing rather than stylistic.
The first version used `mkdirSync`/`writeFileSync` inside `executeStepAgent`, and
the full suite went from clean to one failing port/dev-server test per run — a
different one each time, each passing in isolation. Synchronous filesystem work
in the step hot path blocks the event loop long enough to move the timing those
tests depend on. `node:fs/promises` plus a read-compare-write keeps the step from
blocking, and a repeat step whose roster is unchanged performs no write at all.

Host and container workspace paths are both `/workspaces/<issueId>`, so writing
to `workspaceHostDir` is correct for either transport.

### The delegation fragment

`prompts/delegation.md` is a shared fragment, so every step and every staged
resolve role gets it. It carries `{{CHILD_ROSTER}}`, and `withSharedFragments`
takes the step as a **required** argument and renders the roster from
`stepChildAgents`. Required, not optional: `renderPlaceholders` leaves an unknown
placeholder in the text verbatim, so an optional argument would let a literal
`{{CHILD_ROSTER}}` reach a model. The type checker now forces every call site to
name its step.

The fragment states the ownership rule the old prompts got backwards. A step must
write its deliverable file and must not paste prose instead of it — but a child's
text answer *is* its result, so `STEP_SYSTEM_APPEND` now says both halves.
"perform the task YOURSELF" became ownership of the task and its outcome, with
delegation of bounded reading explicitly allowed; the same for the solo stage
role and the report step's repository reading.

`verificationModeBlock` takes an `execution` flag. Review passes `false`: it used
to be told "Run the repository's own build and tests" in a re-verification round
while the harness blocked it from executing anything. It now hands that item to
the `test` step instead. The `test` step keeps the original instruction.

### Two review axes are two children, not two passes in one head

`review-standards.md` already carried the method — the two questions, the smell
baseline, `REVIEW-EXCEPTIONS.md`, one findings list and one verdict. What it lacked
was isolation: it told the reviewer to answer both questions "one after the other"
in its own context, so the second axis anchored on the first one's conclusions and
stopped looking for what the first had missed. The axes now run as the `spec` and
`standards` children, each in a fresh context, briefed with the baseline and the
exceptions pasted verbatim because a child cannot read the parent prompt.

**Isolation is the property bought; simultaneity came with it.** A review step
runs alone, so it gets the whole measured provider capacity
(`childConcurrencyFor(1)` is 4) and the two axes run at the same time. The engine
divides that capacity only where agents actually run concurrently — a stage's
workers — because a parent blocked in a tool call generates nothing and peak
streams are executors × cap. What isolation buys is still independent judgement;
the wall-clock saving is a consequence of dividing the cap per topology instead of
fixing it at one.

Merging is concatenation and deduplication, never a re-ranking that drops what one
child raised — the reviewer answers a finding it disagrees with in the narrative
instead of deleting it. If the children are unavailable (no roster could be
written and no stale child survived), the reviewer answers both itself and records
that the axes were not isolated that round.

A shared fragment must not point at its own position. `output-contract.md` said
"the Working folder block **above** states its absolute path", which is false under
a different composition and meaningless inside a child brief. The verdict file no
longer has a path in prose at all: `step_result` owns it.

### The verdict is a terminating tool call, not a file the agent places

Measured over 305 step sessions: after the last deliverable was already on disk,
the median step still ran 4 more assistant turns (p90 8, max 35) — 285 minutes of
wall-clock in total, 640 700 output tokens and 161.5 M re-sent cache-read tokens.
Only 4 of 305 ended within one turn of the deliverable. An earlier count of 217
minutes was wrong because it counted turns spent writing the narrative, which the
contract also requires; the number above counts turns after both deliverables.

`step_result` now owns `.issue-step-result.json`. It validates `status` and
`summary` at the tool boundary, writes the file at the working-folder root, and
returns `terminate: true`, which skips the automatic follow-up LLM call
(`docs/extensions.md:2306`). Three failure classes become structural rather than
prose: the run ends at the moment of submission; an invalid verdict is a tool error
the agent fixes in the same turn instead of a `no_report` that re-runs the whole
step agent; and there is no path argument, so the file cannot land inside a
repository clone.

**The file stays the contract.** `parseStepReport`, the outcome state machine, the
retry budgets and `step_outputs.report` are untouched, so stored reports and an
in-flight iteration keep working. The schema declares `status` as the three-verdict
enum and leaves every other field tolerant, because `parseStepReport` already
normalizes findings and execution with malformed flags — tightening those at the
boundary would replace a graceful degradation with a hard failure.

Two constraints are load-bearing. `terminate` only takes effect when every
finalized result in the batch is terminating, so the prompt asks for `step_result`
alone as the last action. And the narrative must be written **before** it, because
nothing after the call happens.

Dropping the follow-up turn costs the engine nothing it waits for: it finishes on
`agent_settled` (`rpc-session.ts:176`), not on a final assistant message, and
`agent_settled` fires unconditionally (`agent-session.js:1557`). `modelReplied`
stays a liveness flag, already true from the tool-call message.

### Images never enter a step's context

`image-guard-extension.ts` hooks `tool_result` and replaces every image block with
a text notice naming the file and the `viewer` child. It is loaded into **every**
step session, and a missing file is fatal to the spawn, like the read-only guard.

`tool_result` rather than `before_provider_request`: stripping on the wire would
leave the image in the session history and re-send it every turn, while stripping
the result means the image never enters history at all. The serialized prefix is
stable from the first turn, so nothing needs evacuating later. `event.input`
carries the tool's own arguments, so the notice can name the real path instead of
guessing which read produced which image.

The built-in `images.blockImages` setting cannot do this job. It has no CLI flag
and no environment variable, its only setter is interactive, and the extension
API exposes settings as a read-only copy. Turning it on globally would also blind
`viewer` itself, which is the one agent that must see the image.

Children never load engine extensions — those are passed explicitly with
`--extension` to the step process — so `viewer` reads images normally. That
asymmetry is the whole mechanism.

Extension path resolution is **memoized**. Resolving it with `existsSync` on every
spawn put synchronous filesystem work in the spawn path of every step, and the
full suite started failing one port/dev-server test per run. Same failure mode as
the synchronous roster write above: this codebase's timing-sensitive tests notice
blocking I/O on the hot path. Resolve once per process.

`stepAgentEnv` covers the local transport only. The docker transport passes env
with explicit `-e` flags, so `PI_SUBAGENT_SCOPE=project` is listed there too —
setting it in `stepAgentEnv` alone would leave containerized steps with the
default user scope and the wrong roster.

### Killing a step kills its children

A delegated child is a separate process, so signalling the step process alone
orphans it. The local spawn uses `detached: true`, making the step a process-group
leader, and `killProcessTree` signals `-pid` — the whole group — on finish, abort
and timeout.

**Children must not be detached.** The vendored extension spawns them without
`detached`, so they stay in the step's group and the group signal reaches them.
Detaching them — which the first version did, so each child could be signalled as
its own group — put every child outside the step's group, and a `SIGKILL` on abort
or timeout runs no shutdown handler, so `session_shutdown` never fired and the
children survived it. The extension still tracks live children and terminates
them on `session_shutdown`, which covers a graceful exit; the group signal is
what covers the paths where no handler runs at all.

The group signal is safe for the docker transport too, without a special case: a
non-detached child inherits the backend's process group, so no group has its pid
as PGID, `process.kill(-pid)` fails with ESRCH, and the helper falls back to the
single process. It never signals the backend's own group.

**Limitation, stated rather than papered over:** for the docker transport the
local process is the `docker exec` client. Killing it does not reach processes
inside the container, so a containerized step's children are not reaped by this
mechanism. The per-task container is disposable, which is the cleanup that
actually applies there.

### Unreadable delegated usage is marked, never folded to zero

`nestedToolUsage` reads a token count out of an RPC line it did not produce, so
`CODING_STANDARDS.md`'s "Untrusted input keeps three states" applies: absent,
valid and malformed must stay distinguishable. The first version returned
`input ?? 0`, which turned a half-readable report into a silently smaller sum.
It now returns a discriminated `{ kind: 'valid' | 'malformed' }`, and a malformed
count travels as `usageMalformed` on the `tool_result` event — the same marker
shape as `decompositionMalformed`. An absent optional counter is still `0`; a
present-but-unreadable one is malformed. The task card shows the count of
unreadable reports beside the delegated spend, so unaccounted tokens are visible
rather than missing.

### Batching is taught as a shape, because the preference alone did not work

`capabilities.md` already told every step to prefer `codemode` over a pile of
single calls, and the agents obeyed the letter of it: across 479 step sessions they
reached for `codemode` on 18.6% of turns — more often than an interactive session in
this workspace does (2.5%). The preference was not the missing piece.

What differed was the shape of the script, measured over the same transcripts:

| metric | interactive session | engine step agents |
| --- | --- | --- |
| inner `tools.*` calls per script | 2.23 | 1.41 |
| scripts using `Promise.allSettled` | 39.3% | 10.6% |
| scripts wrapping at most one call | 27.0% | 72.2% |

Three quarters of engine `codemode` scripts wrapped a single call: they paid the
sandbox hop and saved no turn, which is strictly worse than the plain tool the same
prompt told them to keep for exactly that case. The prose described *when* to reach
for the tool and never showed *how* to batch inside it.

The rule now carries the shape — a `Promise.allSettled` example, the instruction to
chain `await` only where the next call needs the previous answer, and the
single-call script named as the anti-pattern — plus the message-level form of the
same economy, which no fragment stated at all.

The prize is measured rather than assumed: a turn carrying one tool call takes a
median 6.4 s and a turn carrying two takes 7.2 s, so a marginal call inside a turn
costs ~0.8 s against ~6.4 s for a turn of its own. 85.1% of the 27 974 recorded turns
carry exactly one call, and single-call `read` turns alone are 1253 turns / 154 min
at a mean of 269 output tokens — nearly pure round-trip cost.

Two levers were rejected by the same measurement pass and must not be proposed again
on intuition: lowering the thinking level (xhigh runs at 97.0 tok/s against high's
71.7, with the same ~50% reasoning share), and engine orchestration overhead (the gap
between steps is a median 0.0 s over 168 transitions).

### A deliverable is written once, at the end — not maintained while working

The complaint that reached this rule was "it keeps repeating the same actions".
Measured, that was false: iteration 6 shows 45/45 unique calls in refine, 151/138 in
resolve, 97/96 in review, 78/77 in test, 81/81 and 50/50 in the second pass, and no
bash command repeated three times anywhere. What the user was seeing is a different
shape — the tail of a step spent on its own paperwork.

Timestamps of every narrative write inside one resolve of 145 minutes:

```text
+87 min  KOSD-MANUAL-CHECKLIST.md   (x4 by +91)
+108 min .resolve.md              (x2)
+120 min KOSD-MANUAL-CHECKLIST.md, .resolve.md
+140 min .resolve.md
+142 min .resolve.md
```

The code was finished by minute 87. The remaining **55 minutes — 38% of the step** —
went into ten successive rewrites of a narrative and a manual checklist. The test
step of the same iteration spent its last 15 of 91 minutes the same way.

Across all 62 file writes of that iteration: 32% engine report artifacts
(`.resolve.md`, `.review.md`, `.test.md`, `.issue-step-result.json`), 24% product
source, 15% throwaway probes under `/tmp`, 13% hand-written documents in the repo
(`KOSD-MANUAL-CHECKLIST.md` alone written six times), 8% other repo files, 8% product
e2e. Three fifths of the output was not the product.

So the contract now states the timing, which it previously left implicit: a narrative
is a hand-off, not a work log; compose it once after the work is done, and do not
return to revise it. The rule is in `output-contract.md` rather than in the four step
prompts that name a narrative, so every step inherits one authoritative wording.
`step_result` removes the other half of the same churn — the hand-written
`.issue-step-result.json` — by owning that file itself.

**A classifier built for this measurement lied twice, and both lies are worth
recording.** Bucketing a turn by its command text first missed every `cd <long abs
path> && …` line, because the path prefix consumed the match window; stripping the
prefix then made commands mentioning both `/tmp` and the workspace look like scratch
work. Both passes produced a confident "6% of effort reaches product source" that
was an artifact of the regex. The number that survived is the one measured on
unambiguous data: the target path of every `edit`/`write` call.

### The test step rebuilds a harness that already exists

A test step ran 33 minutes and the complaint was that it tests for an hour. It is
not looping and its suites are not slow. Measured on that run:

- the repository's own biometric spec on the published zip: **1.4 min**, 12 passed;
- the full matrix (`--grep-invert [LDAP]`): **6.8 min**, 120 passed, 11 skipped;
- all build/test invocations together: **11.8 of 33 minutes**. The rest is generation.

What the generation bought: **five throwaway specs** (`probe.spec.ts` … `probe5.spec.ts`)
in one scratch directory, **13 revisions** of them, and **32 distinct `/tmp` paths** —
while the same capability already existed twice over:

- `e2e/helpers/biometric-flow.ts` in the repository exports
  `WebAuthn.addVirtualAuthenticator` with a `hasPrf` option (`:47`, `:230`),
  `readErrorGeometry` (`:330`), `openBiometricSession`, `enrolThroughGate`,
  `dismissGate`, `readBinding` — the exact actions being hand-rolled;
- the working folder still holds `probe-biometric-acceptance.js` (36 KB, written
  15 times in an earlier iteration) and four more `probe-*` files.

`step-test.md` forbade hand-rolled harnesses and named their cost, but it never told
the agent to look at what exists first, and its escape hatch — use the repository's
Playwright when `agent-browser` cannot express the check — is legitimate here, because
a virtual authenticator needs CDP. Once through that hatch, nothing bounded the work.

The rule now puts an inventory first (`e2e/helpers/`, the covering spec, `probe*` at the
working-folder root) and gives a new probe a budget: one scratch directory, and past
two revisions the gap is a finding rather than a harness to debug.

**Measurement trap worth keeping:** the first pass read "the repo suite runs in 36
seconds" off five invocations. Those calls launched the suite in the background with
`&`, so the tool returned in 1–3 s and the real duration only appeared in a later
`grep` of the log. Time a backgrounded command from its log, never from the tool call
that started it.


