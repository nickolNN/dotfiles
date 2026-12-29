---
name: buran-ops
description: >
  buran ops — runtime debugging of the buran backend and its flight surface
  inside the dotfiles container (orbit/restart/land/telemetry/analog/dock,
  the no-args flight panel; buran is dotfiles-only, host `buran` is a
  launcher with a flight-only control panel). Use when it misbehaves: empty/stale report, stuck step, wrong DB,
  prompt edit with no effect, a devops run or run-instructions that did not
  land, test failures you suspect are environmental.
---

# buran ops

`<task>` = `<workspaceRoot>/<issueId>`. `workspaceRoot` is
`$BURAN_WORKSPACE_ROOT`, else `$BURAN_DATA_DIR/workspaces`
when that env is set, else the hard-coded local default
`/home/agent/workspace/.buran/workspaces`
(`backend/src/deps.ts:99-101`). In the container image the same tree is
`/workspaces` (`backend/src/workspace/paths.ts:3`).

## Flight surface

`buran` is **dotfiles-only**: the apparatus runs only inside the dotfiles
repo's energiya container — never in another folder's container, never on the
host. On the host `buran` is a LAUNCHER (bash + docker): no-args opens the
dotfiles FLIGHT control panel (`energ/bin/host-panel.sh`, cwd-independent) —
flight ops only (orbit / restart / land / telemetry / analog / the
in-container flight panel), hard-separated from the energiya CONTAINER panel
(launch/stop/console/ports live there); the e) link always jumps to the
energiya panel, which links back via b) when the folder has buran. Verbs
`docker exec` into the running dotfiles container (hint if stopped), `dock`
opens its console. Energiya
launches in any folder; buran only in dotfiles, no container picker. Inside,
every verb runs locally (`bin/flight.sh`): `orbit` (взлёт — backend + frontend up, waits for readiness,
idempotent), `restart` (services only), `land` (посадка — stops the services;
container teardown is host-side `energiya`), `telemetry` (service status; `-f`
tails logs), `analog` (test flight), `dock` (`exec pi`). No args inside opens the
flight panel (fzf, frozen `energ/bin/panel-lib.sh` engine) — service CONTROL,
dotfiles-only; `energiya` no-args inside opens the environment panel —
container OVERVIEW (listening ports, buran services, tmux/pi sessions), in
any energi container even without buran. `help <verb>` and per-verb `-h` give
Russian help.

## Live DB and restart safety

No `sqlite3` CLI, but Node 24 ships `node:sqlite` — use it. The DB is
`backend/data/buran.db` (`DEFAULT_DB_PATH`,
`backend/src/db/paths.ts:3-6`), or `$BURAN_DATA_DIR/buran.db`
when set (`dbPathFromEnv`, same file, lines 8-11). That env moves the **DB
only**; workspaces keep their own root (above). A same-named file elsewhere
(`…/.buran/buran.db`) can exist with zero tables — it is a
trap, not the live store.

On restart `reconcileInterruptedRuns` (`backend/src/db/reconcile.ts`) fails
`step_runs` pending/running/needs_input, `iterations` running/preparing
(pending too, under a preparing issue), `issues` running/preparing/question.
`iterations.draft`/`step_runs.aborted` are inert — "non-terminal" ≠ active.

```bash
cd /home/agent/workspace/buran/backend && node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('data/buran.db', { readOnly: true });
const left = (t, s) =>
  console.log(t, db.prepare('select id, status from ' + t + ' where status in ' + s).all());
left('step_runs', "('pending','running','needs_input')");
left('iterations', "('running','preparing','pending')");
left('issues', "('running','preparing','question')");
"
```

Empty lists = safe. `buran orbit` starts `npm run start` = `tsx src/server.ts`
— **no watch**: `backend/src/**` edits need `buran restart`. Only
`npm run dev` (`tsx watch src/server.ts`) reloads sources. `prompts/**` is in
neither watch set, but needs no restart: `readPrompt` re-reads on mtime+size
change (`backend/src/workflow/prompts/loader.ts:17-27`), so the text ships on the next
spawn of any step agent.

## API prefix

Every route lives under `/buran/api/v1` — declared per router, not in
one place: `routes/issues/paths.ts:2-3`, `routes/repos.ts:30`,
`routes/admin.ts:11`, `routes/models.ts:8`, `routes/settings.ts:29`,
`routes/stream/contracts.ts:6-10`. There is
**no `/api/...` alias**: `GET /api/issues` → 404 while `GET /ping` → 200 (health
is `/ping`, unprefixed). A 404 on a remembered `/api/...` path is a prefix
mistake, not a missing feature — re-read the `API_PATH` constant of that router
before concluding anything is unimplemented.

## DevOps run (workspace preparation)

Issue-level, not a pipeline step: `PIPELINE_STEPS` stays
`refine, resolve, review, test, pr` (`backend/src/validation.ts:3-8`); `'devops'`
exists in `shared` `PipelineStep` only so the run has a step label.

- `POST …/issues/:id/devops` → `202 {ok, devopsRunId}`, id = `<issueId>/devops`
  (`SessionAddress.forIssueRun(issueId, 'devops')`); a second start while one is
  active → `409 {error:'devops run already active'}`.
- `GET …/devops/status` and `GET …/devops/run` behave exactly like their report
  twins (below): the newest issue-level `step_runs` row, then `StepRunWithLog`
  with stdout, stderr, session events and per-model stats.
- What it does: for every issue repository with `bootstrap_enabled` (NULL counts
  as enabled) whose clone exists (`<task>/<repo>/.git`) it deletes the old
  `RUN_INSTRUCTIONS.md` + `DEV_SERVER.sh`, runs the agent, and writes
  `repositories.run_instructions` + `run_instructions_status` =
  `generated | failed`. Those two columns are the only record: there is **no
  `issues.bootstrap_error` column**. Diagnose via the status column, the
  `devops` step run, and `<task>/WORKSPACE_INSTRUCTIONS.md` (the port map).
- Ports: `allocateDevPort` (`backend/src/port-allocator.ts`, 5100–5299) → the
  entry script gets it as `PORT`, so it must honour `"${PORT:-<written port>}"`.
  `{{DEV_SERVER_PORT}}` in `prompts/devops.md` is always a concrete number.
- `<task>/pw-browsers.sh` is copied into every task workspace by
  `installWorkspaceHelpers`; prompts call it by name, never by a host path.

## Report artifacts

After every terminal iteration the **engine** mechanically collects the
structured report (`emitIterationReport` → `buildEngineReport`,
`workflow/iteration-report-engine.ts`, hooked in
`workflow/run-issue-iteration.ts`): it writes `report.json` from the persisted
step outputs at `<task>/`, then spawns the **task manager** («менеджер задачи»)
to compose `report.md`, renders `report.html` from the pair and refreshes the
result snapshot. The manager is a task-attached agent outside the pipeline (like
devops, `IssueRunKind.manager`), an advisor/delegator that never edits code. It
is FAST and write-only: all step texts (step JSON summaries/findings/decisions,
`.<step>.md` narratives, `TASK-NOTES.md`) are inlined into its prompt; no bash,
no git, no file exploration, no re-verification — one composition pass writes
`report.md`. The old slow report agent (read files, loop tools) is gone. The
same manager runs on demand: `POST …/issues/:id/report` → `202 {ok, reportRunId}`
(`spawnManagerAgent` → `runManagerAgent`). The step label is
`PipelineStep.manager`; the artifact names (`report.md/json/html`) are unchanged.
Composition rules live in `prompts/manager.md` — this file only needs the
operational facts:

- Before each emit or manager run `archiveReportArtifacts` moves the previous
  pair into `<task>/reports/<stamp>/`; a failed archive aborts the manager run
  and skips the engine emit (logged, not thrown).
- `/result` serves the snapshot while the root is empty, flagged via
  `x-artifact-source`/`x-artifact-mtime` (mtime is ISO-Z without milliseconds);
  `404` only when neither exists.
- `GET …/report/status` — see above. `GET …/report/run` → `StepRunWithLog`, which
  is how the UI restores the output panel after a reload.
- Warning channels: `warnings` in `/report/status` and the
  `x-artifact-warning` header (non-ASCII percent-encoded, else Node rejects the
  header). Two detectors feed them: a model id in the authored files, and
  reading a previous `reports/**`/`.iteration-results/**` copy
  (`anchored on previous report: <path>`).
- On restart `resumeOrphanedManagerRuns` (`workflow/manager-recovery.ts`)
  resumes orphaned manager runs: rows still running/pending (or failed with the
  restart-interrupted feedback) are closed as `failed` 'process restarted' and
  the manager is relaunched once every iteration is terminal.
  `POST …/report/reembed` rebuilds the page from the existing markdown.

Chat mode (implemented): `POST …/issues/:id/manager/ask` `{question}` →
`202 {ok, askRunId, chatId}` spawns a fresh read-capable manager
(`IssueRunKind.managerAsk`, tools `read`+`bash`, skill `task-manager`,
`prompts/manager-chat.md`); the answer is its trailing assistant text, stored in
`manager_chats` (`GET …/manager/chat` → `{chats, active}`). One ask per issue
(`isManagerAskActive` → 409). `propose_iteration(context)` surfaces a confirm
(`title 'Предложить итерацию'`) through the question→SSE→InlineQuestion path;
`POST …/manager/ui-response` `{id, confirmed}` answers it and, on «Да», creates an
iteration via `createNextIteration(context)`. `append_task_notes` appends to
`<task>/TASK-NOTES.md`. Chat never flips the issue status or edits code.

## Did the prompt edit reach the agent?

`readPrompt` caches by `(mtimeMs, size)`; `prompts/` is outside `tsx watch`,
so an edit applies on the next spawn with no restart — but never assume it
shipped. Read the delivered text and tool mix from the agent's own session:

```bash
ISSUE=<id>
f=$(ls -t /home/agent/.pi/agent/sessions/\
--home-agent-workspace-.buran-workspaces-"$ISSUE"--/*.jsonl|head -1)
jq -s -r '[.[]|select(.type=="message" and .message.role=="user")][0]
  | .message.content
  | if type=="array" then map(.text//"")|join("\n") else . end' "$f" \
  | node -e "let t='';process.stdin.on('data',d=>t+=d).on('end',()=>{
      console.log(t.length, ['Rebuild, never patch','Final self-check']
        .map(k=>k+':'+(t.split(k).length-1)));
    })"
jq -r 'select(.type=="message" and .message.role=="assistant")
  | .message.content[]? | select(.type=="toolCall").name' "$f" | sort | uniq -c
```

The first `role=user` message is the full prompt — judge it by LENGTH + a
marker, not mtime: stale cache and ignored rule look alike. Heavy
`bash`/`read`/`edit` + `write` 0–1 ⇒ patched; same size, new hash ⇒ edit.

## Inspecting generated HTML

```bash
node -e "
const fs = require('fs');
const html = fs.readFileSync(process.argv[1], 'utf8');
const count = (tag) => (html.match(new RegExp('<' + tag + '[ >]', 'g')) || []).length;
console.log(
  'svg', count('svg'), 'table', count('table'), 'details', count('details'),
  'links', (html.match(/href="http/g) || []).length,
);
" /home/agent/workspace/.buran/workspaces/<id>/report.html
```

## Tests and the quiet window

Run each suite from its own workspace — no root vitest config; frontend
specs need `jsdom` from `frontend/vite.config.ts`; root `npx vitest run`
fails ~60 files (`document is not defined`). One run per container.

An "X is absent" claim needs a self-test of that pattern on a known-present
line: without `-E` alternation is BRE and its silence proves nothing.
Quote a `:line` with `stat -c '%y %s' <file>` beside it: `src/**` changes
every few minutes here, and a citation without mtime starts a staleness
argument instead of a code one.

```bash
cd /home/agent/workspace/buran/backend && npx vitest run
cd /home/agent/workspace/buran/frontend && npx vitest run
pgrep -af '[v]itest|[t]inypool|[c]ustom-esbuild|[n]g build' || echo quiet
```

## Security contract

`isAllowedOrigin` (`backend/src/http/origin.ts`): absent `Origin` (curl/e2e)
allowed; `null` rejected; localhost/127.0.0.1/[::1] any port; exact
`BURAN_ALLOWED_ORIGINS` strings allowed; `*` dropped; `BURAN_LOCAL=1` allows
any origin. Foreign
`Origin` on a mutation → `403 {error:'origin not allowed'}` in `app.ts`
`preHandler` (a bare 403 can also be body validation — compare the body);
html sandboxed (`allow-scripts allow-popups` → opaque origin). `app.ts`
`onResponse` logs every mutation (no bodies/headers beyond `Origin`):
`mutate <METHOD> <url> origin=<…|none> status=<code> at=<ISO>`.

## Inter-agent coordination

The rooms package (`pi-agents-talk-to-each-other`) was removed from the image;
`PI_AGENT_ROOM` and `~/.pi/agent/rooms` no longer exist. Coordination is via
subagents and the buran UI.
