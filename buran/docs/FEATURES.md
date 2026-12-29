# Features — what the system does

Behaviour, in the present tense. The rules that cannot be read off the code are
in [`DESIGN-NOTES.md`](DESIGN-NOTES.md); this file is the map between them.

## Pipeline

Steps run in the canonical order `refine → resolve → review → test → pr`
(`backend/src/workflow/iteration/pipeline-order.ts`), whatever order the API
received. Every step is optional, and the default set is `refine` + `resolve`;
`review` and `test` are chosen independently of each other, and `pr` is added by
`desired_result: 'pr'` (or by `create_mr` on a repository). The engine executes
in canonical order regardless of how the form ordered the checkboxes.

Each step ends by calling `step_result`, a terminating tool
(`backend/src/pi/step-result-extension.ts`) that validates `status` and `summary`,
writes `.issue-step-result.json` at the working-folder root and ends the run
(`status`, `summary`, `scenarios`, `findings`; shape in
`prompts/output-core.md` plus the per-role sections `output-narrative.md`,
`output-findings.md`, `output-decisions.md`, `output-reuse.md`,
`output-publishing.md`, `output-artifact-style.md`). It takes no path, so the verdict cannot be placed
inside a clone, and the run stops at submission rather than drifting on afterwards.
The engine reads the file after the step and maps
`pass → success`, `fail → failed`; `blocked → needs_input` is refine's alone —
every other step's `blocked` becomes `failed` and routes back to development
(see DESIGN-NOTES §10). The file counts only
when it was written **during** the step — the engine snapshots the candidates'
mtime before the run, so an untouched file is the previous step's verdict. A copy
left inside a repository clone is read as a fallback and logged as a warning.
With no file at all the exit code decides: `0 → success` (with an empty report
field), otherwise `failed`; the run never crashes on a missing report.

**Feedback loop.** A `fail` from `review` or `test` rolls the pipeline back to
`resolve` with `attempt + 1`, but only when a finding is `major` or `critical`
(`blockingFindings` in `shared/src/step-result.ts`). A `fail` made of
`minor`/`low`/`info` advances like a pass, and a `pass` is never overridden by
severity. The safe side is explicit too — an untrustworthy `fail` is blocking
(the cases: DESIGN-NOTES §2). A blocking finding also
carries a `kind` (`FindingKind` in `shared/src/status.ts`) that decides where it
routes: `defect` (default) → `resolve`; `plan` (the approach itself is wrong) →
an autonomous re-plan; `decision` (an irreversible choice) → terminal `failed`.
`MAX_PIPELINE_ATTEMPTS` (`shared/src/workflow.ts`) bounds both the resolve retry
and the re-plan; when blockers remain after the budget the iteration ends
terminal `failed` with a diagnosis — it never parks for a human.
`{{ATTEMPT_LIMIT}}` and `{{VERIFICATION_MODE}}` carry the number and the round
into the prompts, so no limit is written as a literal in markdown.

**Change-class gating.** Which downstream steps run is decided by resolve's
actual `changeClass`, not by the plan's expectation: a skipped step never
spawns an agent, and an empty diff is a legitimate pass. The test step is the
verification gate — the regression suite once, then the plan's acceptance
criteria and resolve's reported scenarios in the running app. The invariant
and its owning code (`changeClassSkips`, the runner skip loop,
`StepReport.changeClass`): DESIGN-NOTES §2.

**Autonomy after refine.** The human's only touchpoint is the interactive refine
(grilling); after it the pipeline runs to a terminal state on its own. A
`plan`-level blocker routes back to refine in **autonomous mode** (the `replan`
transition): the question and round tools are off, the prompt carries an
`AUTONOMOUS RE-PLAN` block, and the agent revises `plan.md` itself from the
blocking findings, recording its choices in the report's `decisions` array. A
reversible `decision` is self-resolved with a conservative default and logged the
same way; only an irreversible one fails terminally. The task manager surfaces
every autonomous decision in `report.md` for async review. The refine self-retry
and pipeline-attempt budgets are unchanged. The gating mechanics
(`PI_REFINE_AUTONOMOUS`, the interactive-refine-only exemption, the replan
attempt accounting): DESIGN-NOTES §10.

**Who proves what.** `review` proves a defect from `file:line`, `test` from a
reproduction; whoever can prove it files it and the other mentions it in
`summary` — one defect, one development cycle. The filing rule is
`prompts/step-scope.md`, appended to every step prompt. The axis split and the
optional-neighbour rule are DESIGN-NOTES §1–2; the role-scoped prompt shape is
§14.

**Read-only is enforced, not requested.** The `review` session is
spawned with a pi extension (`backend/src/pi/read-only-extension.ts`) that rejects `bash` calls
which execute code — package managers, language runtimes, build/lint/test
runners, containers, network fetches, mutating `git` (`sed -i`, `find -exec`
included) — and `ast_grep_replace` or a browser-driving tool (`agent-browser`,
`chrome_devtools`, `playwright`). `codemode` stays available but is not a way
around the rule: its nested tool calls go through the same hook, so
`tools.bash(…)` inside a script is blocked and the script fails with the reason.
`write`/`edit` stay available for the narrative — the verdict file itself is written by `step_result`; inspection commands
(`git status|diff|log|show|blame`, `cat|grep|sed -n|find|ls|wc|jq`) pass. A
blocked call comes back to the agent with the reason, so a round cannot
"verify by running" a suite or a build: anything only running can show belongs
to `test`. The ways around the first-word check are closed, and allowance is by
resolved target, not by runner — `npm run lint` is refused (see DESIGN-NOTES
§9).
The tree must come out of the step unchanged, so the mutating file commands
(`rm`, `mv`, `cp`, `touch`, `tee`, `sed -i`) are blocked for the same reason as
`--fix` — unless every target they name is in `/tmp` or `/dev/null`, which is
scratch, not the tree.
Static analysis is the one execution the step keeps: linters and `tsc --noEmit`,
directly or through `npx` / `pnpm exec`, never with a writing flag. A missing
extension file is a refusal, not a warning: the spawn throws rather than run an
unguarded review. The prompt states the same ban list, but the gate is the
extension. The task manager is write-only by spawn (no bash, no git, no file
reads), so it never reaches this gate.

**Two axes, one verdict.** The review reads its own repository's rules before
judging: `CODING_STANDARDS.md`, `CONTRIBUTING.md`, `AGENTS.md`, the rule files
under `docs/`, and `docs/REVIEW-EXCEPTIONS.md` — a recorded decision is not a
finding, and a change that breaks the reason behind it is. Spec is judged first
(a beautiful implementation of the wrong behaviour is `major`), standards
second, and only feedback a machine does not already produce is filed. The
smell vocabulary (the twelve Fowler heuristics) is a judgement call, capped at
`minor`, so a standards pass never sends the change back on its own.

**A step trusts its working folder, and the checkout's own pi stays out of
reach.** Every spawn carries `--approve` (`sessionArgs` in
`backend/src/pi/rpc-spawn.ts`). A step's cwd is the engine-owned issue workspace,
never a repository checkout: pi reads project resources from `cwd/.pi/*` and
`.agents/skills` of its ancestors only, and the repositories sit *inside* that
folder as subdirectories, so their `.pi/extensions`, `.pi/settings.json` and
`.pi/mcp.json` never load. RPC mode has no trust prompt, so the flag makes the
decision explicit instead of inherited from `defaultProjectTrust` or a folder the
human once trusted in their own pi. Trust is also what pi-lens reads: under
`--no-approve` every step ran `untrusted` and pi-lens said so in the transcript
("pi has not trusted this project"), refusing catalog LSP spawns, project PATH
entries, project linters/formatters and tool installs. `--approve` restores them;
the banner has no separate switch. Isolation is held by the guard extensions,
`PI_SUBAGENT_SCOPE=user`, `PI_SKILL_ALLOW` and `PI_OFFLINE=1`. Global settings, our
`-e` extensions and `AGENTS.md` context files are untouched either way — trust
gates project-local resources only. MCP servers stay available to every
step: the prompts promise `web-search`, and pi's `--tools` allowlist keeps MCP
tools anyway, so a read-only step is held by the guard's tool-name patterns
(`mcp__chrome_devtools__*` and friends), not by a spawn flag. The model probe
refuses project resources and additionally keeps MCP off — it only lists
models, so nothing it answers depends on a server (`PROBE_ARGS` in
`backend/src/pi/models-probe.ts`).

**Skills per step.** Each step spawns with skill discovery off and an explicit
allowlist (`STEP_SKILLS`): refine gets `refine`, `grilling`, `codebase-design`,
`domain-modeling`; resolve `clean-code`, `tdd`, `codebase-design`,
`diagnosing-bugs`, `verification-before-completion`, `agent-browser`,
`frontend-design`, `ponytail`; review `clean-code`; test `agent-browser`,
`verification-before-completion`, `diagnosing-bugs`; report `artifact-style`,
`glyph`; devops `container-environment`, `devops-recipes`; pr none, because its skill is injected
verbatim. Refine, resolve, review and test also get the two `pi-lens-*` skills,
but the habit comes from the injected `prompts/lens.md`, not from them. Two
facts the fragment states:
a cold index answers `available: false` and starts a background build (retry
once, do not walk away to grep), and devops warms it with one `project_report`
before the steps that navigate. The verification ladder the lenses sit beside —
typecheck, lint with autofix, the tests covering your files — is container-wide
context (`CONTAINER_AGENTS.md` → `/home/agent/AGENTS.md`), not a per-step copy. Anything else a step does not see. Resolve's TDD obligation is not left to that allowlist — it is injected
text (`prompts/resolve-tdd.md`). Staged resolve hands the same allowlist and the
same `skillRouting` trigger block to every agent it spawns — workers, stage
coordinators and the final lead (`staged-resolve/agents.ts`, `stage-prompt.ts`).
Staged agents also read the same `lens.md`, `resolve-tdd.md` and
`browser-driving-brief.md` fragments as a single-mode resolve. Devops gets its
own routing block in `loadDevOpsPrompt` but no driving fragment: its checks are
curl-based, and its browser-capable `ir-worker` child receives the full
`browser-driving.md` through `childDrivesBrowser`.
`test` and the children whose tool selection allows a browser keep the full
`browser-driving.md`: they drive the scenario matrices the brief only summarises.
The driving
rules reach a child when its own tool selection allows a browser
(`childDrivesBrowser`), not by role name.

**Skills are called, not opened.** Pi ships skills as name + description + a
file path and tells the model to `read` the file "when the task matches"; a step
does not open it on its own. So the harness gets the missing piece as an
extension — `~/.pi/agent/extensions/skill-tool.ts`
registers a `skill({ id })` tool, the shape OpenCode/Kilo use and Claude Code has
as `Skill`: its description enumerates the skills, an id the user named counts as
valid, the returned text carries the skill directory, and a skill already loaded
is not pasted twice. The pipeline bounds it the same way it bounds `--skill`:
`PI_SKILL_ALLOW` makes a step advertise exactly its own set, and `pr`, with an
empty set, sees no skills at all. The limit is enforced, not just advertised
(see DESIGN-NOTES §9).

**Skills say when to call them.** Each allowlisted skill has a routing line
(`backend/src/workflow/prompts/skill-routing.ts`), placed **before the step
body** as a short list: `- \`skill("clean-code")\` — you are about to write the
edit, not after it`. Before the body rather than after it, so the list is read
while the plan is being formed, not after the verdict format has been read. The
descriptions pi advertises were written for a human user ("Use
when the user says…"), and in a step that condition never arrives, so the table
supplies the trigger instead — one line per skill, nothing restated from the
skill itself. A skill without a routing line, or a routing line for a skill no
step loads, fails `backend/test/skill-routing.test.ts` (which also holds the
position: heading before `Output contract`), and a skill named in a
step's prompt (as `the "x" skill` or as `skill("x")`) must be in that step's
allowlist — `backend/test/step-skills.test.ts`. `bin/skill-usage.mjs` reads the
session logs and reports per step how many sessions opened a skill file, how
many `skill` tool calls happened (and in how many sessions; a call nested in
`codemode` counts too — it is a real `tool_call` but not a transcript entry), how many lens
calls happened and how often `agent-browser skills get` was used — the number
that makes this measurable instead of felt.

**Iterations.** An iteration is `number > 1` when it continues previous work: its
prompts carry `Previous iteration outcome` (the resolve step's `status` +
`summary` from the previous iteration plus the result document, capped at ~4000
characters). One issue has at most one `running`, one `pending` and one `draft`
iteration; creating or repeating while one is queued answers `409`, and
`POST /iterations/:id/queue` moves `draft → pending` and starts it at once when the
issue has no `running`/`preparing` iteration — otherwise it waits for that iteration
to finish. Aborting an iteration releases the slot to the queued one, and a backend
restart resumes a queued iteration instead of leaving it waiting. A `pending`
iteration can be aborted from the card, which is also how a queued draft is called
off.

A backend restart also recovers an interrupted `running`/`preparing` iteration:
its unfinished step is marked failed (`process restarted`) and the run resumes
from that step — or from the next pipeline step when every recorded step already
succeeded, and straight to `completed` when the pipeline was exhausted.
`POST /iterations/:id/resume` answers immediately after validation; the resumed
run continues in the background.

## Workspace preparation

Runs when the issue starts, and again for the changed rows when its repositories are
edited (`PUT /issues/:id/repositories`): clone each repository through a bare cache
(`originals`), then a deterministic install chosen by the manifest
(`package-lock.json → npm ci`, `pnpm-lock.yaml → pnpm install`, `yarn.lock →
yarn install`, `bun.lock(b) → bun install`, `package.json → npm install`,
`go.mod → go mod download`). A repeat run neither re-clones nor reinstalls — all
iterations work against one checkout; the repository edit relies on that, so it only
fetches what was added.

While it runs, the issue is `preparing` and the iteration `pending`; a clone or
install failure makes both terminal `failed`. Progress is published as SSE
`workspace_progress`: `creating_dirs` → `cloning` per repository →
`checking_instructions` → `devops` per repository without a current instruction →
`installing` → `dev_server` per repository (with the discovered `devPort`) →
`ready`; a dev-server start failure is `status: 'warning'` and does not fail the
preparation, and when no devops agent ran (every row served from the instructions cache) the
reason is still persisted as a failed `post-prepare` devops row the panel can show.
A manual DevOps run requested while the workspace is still being prepared is refused
(409, `workspace preparation in progress`) instead of starting a second agent on the same
session.
The devops agent's live stdout/stderr rides the normal `log` events
on `issue.<issueId>.devops` and is persisted in `step_runs`/`step_outputs`, so it
survives a restart.

**Devops agent.** For every repository whose `run_instructions` is not
`generated` for its own row, or whose checkout has no `RUN_INSTRUCTIONS.md`, the
engine runs `prompts/devops.md` with `{{REPO_DIR}}`,
`{{REPO_NAME}}`, `{{DEV_SERVER_PORT}}`, `{{TAG_INSTRUCTIONS}}`,
`{{CACHED_INSTRUCTIONS}}` and `{{CREDENTIALS}}`. The agent inspects the project,
installs and builds it and writes `RUN_INSTRUCTIONS.md` into the clone;
`DEV_SERVER.sh` and the proof that the port answers belong to the **entry repo
alone** — the row flagged `issue_repositories.dev_server`, handed to the agent as
`{{REPOS_REQUIRE_DEV_SERVER}}` (one name, empty when the issue has no entry). A
non-entry repo is graded on its build and its instructions, never on a server it
does not own, and it must not start a sibling's script to guarantee the entry.
Every probe is bounded (`curl -m 5`, `timeout 10` in front of anything that can
sit on a socket): an unbounded call on a streaming or WebSocket route freezes the
run instead of failing it, and a frozen run leaves no instructions at all.
Success sets `runInstructions` +
`'generated'`; failure clears the text and sets `'failed'`. That cache belongs to
**the task's repository row** (`issue_repositories.run_instructions`), not to the global
registry: two tasks using the same URL get their own instructions, and a repository added to
a live task keeps what was generated for it even when the URL is absent from the registry.
The registry copy is kept as a mirror, and it is what the Repositories page shows. A previous run's
instructions are passed back as a cache to verify and update, not to trust; the
start script is never cached, because it lives on the disk of one clone. Both
files are infrastructure: `prepareIssueWorkspace` adds them to
`.git/info/exclude` so the `pr` step cannot ship them.

**Port contract.** `allocateDevPort` gives the issue one entry port from the
managed range, held by the process that allocates it (the range and the per-pid
window: see DESIGN-NOTES §9). An exhausted window says so with the numbers an operator needs — window, slot, managed
range, and how much of it belongs to live tasks — and the server logs the chosen window at
startup. Stored on `issues.dev_server_port`, while `issues.dev_server_pid`
records the process it started. The same number goes to every repository
analyzer, and the system starts exactly one `DEV_SERVER.sh` — the one of the row
flagged `issue_repositories.dev_server`, which validation requires to be
bootstrap-enabled — passing it in `$PORT`, so the entry script must honour
`"${PORT:-<written port>}"`. A new iteration reuses the port (`reserveDevPort`)
and moves only when the old one is busy. A run that produced no
`RUN_INSTRUCTIONS.md` returns the port and clears both columns. At boot
`reconcileInterruptedRuns` clears the stored pid and port of any issue whose dev-server
process no longer exists, so a restart cannot leave the task pointing at a dead
port; between restarts the API projects the same rule, reporting both fields as
null whenever the stored pid is not alive — which is also what takes the port
badge off the task list, since that card reads the port alone. The
`DEV_SERVER.sh` side of it writes `.dev-server.pid` into the clone and leaves the
file behind with a dead number after a stop: the reader checks liveness, so it is
litter and not a lie.
Repositories other than the entry point are upstreams on their own ports,
outside that range, recorded in `WORKSPACE_INSTRUCTIONS.md`.

**Micro-frontends.** A shell plus N remotes, each its own repository, all behind
one origin: recognised by `nginx-local/`/`docker-compose.yaml`, a `servePath`/
`baseHref`/`base` subpath, Module Federation (`remoteEntry.js`, `exposes`,
`remotes`) or a runtime `remoteComponentsUrl` key. Docker-in-docker is
unavailable, so the compose file is translated into a native nginx run
(`host.docker.internal → 127.0.0.1`, volume paths → the real build output), with
the proxy config kept at the workspace root as `nginx-workspace.conf` — outside
every repository. A missing nginx falls back to a small Node reverse proxy.
The recipes themselves (shape signals, compose translation, non-root nginx,
the script variants, the proxy config) live in the on-demand `devops-recipes`
skill; `prompts/devops.md` keeps the universal rules and points at the skill
where a step needs a recipe.

**Tag instructions.** A tag carries `run_instructions` describing how to run the
whole set together (proxy, ports, env), and they outrank the prompt's defaults.
The agent writes `WORKSPACE_INSTRUCTIONS.md` at the task root; after a successful
preparation the engine stores that text on the tag, so the next task reuses it.
A real edit of `tag.run_instructions` through `PUT /tags/:id` invalidates the
`run_instructions` of its repositories (`null` + `'unknown'`); the write-back from
`WORKSPACE_INSTRUCTIONS.md` does not, because it describes one task's ports.

## Execution topology

`refine` sizes the work and declares `execution` in its step result:
`mode: 'single' | 'stages'`, plus `stages[{ index, name, task, executors,
decomposition }]` and a `rationale`. The engine follows it deterministically
(`planExecutionMode`), bounded by `iteration.worker_count`
(`maxExecutorsFor`, fallback `DEFAULT_MAX_EXECUTORS` in
`shared/src/execution.ts`), which is a concurrency ceiling and never a plan
limit.

- `single` — one agent holds the whole change; more than one declared executor is
  a planner error.
- `stages` — ordered stages, each with 1..worker_count workers running at the
  same moment, then a final lead that integrates every stage and writes the step
  result. A single stage with 2+ workers is one parallel wave: no stage
  coordinator, the final lead integrates the workers itself (N+1 agents, not
  N+2). A single stage with one executor is `single` and is rejected.
- A malformed plan (bad `index`, `executors < 1`, a `decomposition` count that
  differs from `executors`, top-level executors on a staged plan, an unknown
  mode) is not executed and not silently reshaped: `refine` re-runs with the
  specific reason; when its retry budget is gone the iteration fails and
  `resolve` never starts (see DESIGN-NOTES §7).
- Stage outcomes live in `.issue-stage-<i>.json` (workers:
  `.issue-stage-<i>-worker-<w>.json`) and survive a restart only inside one
  iteration and one plan — `runStagedResolve` writes `.issue-stage-manifest.json`
  and drops stale stage files when the plan changed.
- Each staged agent has its own `StepAgent.id` (`run.<stepRunId>.s2.w1`,
  `run.<stepRunId>.s2.lead`, `<stepRunId>` for the final lead), its own SSE
  stream (`/agents/stream?agentId=`) and aggregated stats.

### Delegation to subagent children

Every step can delegate bounded work to its own subagent children through the
vendored `subagent` extension. One shared roster is written once at backend
startup into `<workspaceRoot>/.child-roster` (`writeChildRoster`); each step spawn
passes `PI_SUBAGENT_ROSTER_DIR` plus `PI_SUBAGENT_ALLOW=stepChildAllow(step)` and
`PI_SUBAGENT_SCOPE=user`, so the per-step subset is an allow-list, not which files
exist — a review step cannot call a writing `ir-worker`. Child ids carry the `ir-`
prefix: `ir-viewer` (only `read`) exists for every step; `ir-recon` for
refine/pr/report; `ir-worker` for resolve/test/devops; `ir-standards` and `ir-spec`
for review, each judging one axis in its own context and returning findings the
reviewer merges into one list and one verdict. Children cannot delegate further,
and a child's answer returns as text — the step still owns its deliverable and its
verdict. The roster invariants and the `project`-scope trap: DESIGN-NOTES §11.

Child token usage is added to the calling session's totals and shown on the task
card as delegated spend. A result whose usage counts cannot be read is counted
as malformed separately instead of being folded into zero.

While a delegation runs, the tool narrates one progress line and the engine turns
the extension's own per-child detail into a roster the UI can read: each child is
shown in the step's session view with its name, status (pending, running, done,
failed, aborted), turn and token counters, model, and a one-line tail of what it
said last (`subagentDelegation` in
`frontend/src/components/session-view/pi.ts`, extracted from the pi-native
`tool_execution_update` of the `subagent` tool, rendered by
`components/session-view/DelegationBlock.tsx`). Only that summary crosses the
stream — a child's transcript never leaves the parent's event. At most eight
children are listed, matching `MAX_PARALLEL_TASKS`; the rest are counted in
`dropped` and named as such. When a step agent's extension is older than this and
reports no detail, the roster falls back to the numbers in the narrated line.

Images never enter a step's context: an engine extension replaces an image tool
result with a text notice naming the file and the `ir-viewer` child, because an image
left in history is re-sent on every later turn.

The desktop header shows the total live LLM streams across running tasks; the task
card shows the planned executor width of the current stage, the observed live
streams, and the delegated spend. All three are observation, not a quota. While an
agent is delegating, its stream count is the number of children running now, not
the one blocked parent — a step with three live children counts as three.

## Report artifacts

On a terminal iteration the ENGINE mechanically collects the structured report
from the persisted `step_outputs` (`buildEngineReport`,
`backend/src/workflow/iteration-report-engine.ts`): a `report.json` (status,
summary, `steps[]`, `merge_requests`, `findings`, `changeClass`, `screenshots[]`).
`emitIterationReport` then spawns the **task manager** («менеджер задачи») to
compose `report.md` — the brief human summary in Russian (verdict first, итог, MR
links, key findings, `changeClass`; also loadable as task context). The manager is
a task-attached agent outside the pipeline (like devops, `IssueRunKind.manager`),
an advisor/delegator that gathers, answers and summarizes; it never edits code.
It is FAST: all step texts (the step JSON's summaries/findings/decisions, the
`.<step>.md` narratives and `TASK-NOTES.md`) are inlined into its prompt, and its
tools are write-only — no bash, no git, no file exploration, no re-verification.
One composition pass writes `report.md`, done. The old report agent that read
files from disk and looped tools (git re-runs) for minutes is removed. The same
manager runs on demand (`POST /issues/:id/report`, trigger `manual`). The engine
renders `report.html` from the pair (`backend/src/workflow/report-render/`), then
`bin/embed-screenshots.mjs` inlines the screenshots; the gallery carries only the
shots this iteration's step reports cite (`referencedScreenshots`), each ref
containment-checked against the screenshots directory. Neither path
writes HTML directly. Screenshots are COLLECTED from the shots the step reports
cite, never generated by the report; the change set comes from the persisted JSON
— no git re-discovery.

Every terminal iteration also writes `report-<n>.md` at the task root — the
engine's mechanical log (step statuses and the raw step reports). The manager
does not open it: the step texts it needs are already inlined into its prompt.
The change set comes from the JSON — no git re-discovery.

The same manager answers the user's questions in a chat modal and can propose
the next iteration — see «Chat with the task manager» below.

The page is single-file and opens from `file://`: inline CSS with light and dark
themes, a `<dialog>` lightbox, markdown rendered through an escaping subset (raw
HTML stays text, `javascript:` links are neutralised), no external images or
`../` paths. Composition is the renderer's decision, not the author's: `##
Answer` comes first, everything that smells of the run (`execution`, `итерац`,
`шаг`, `timeline`, `change set`, `findings`, `reproduction`) is collapsed into one
`<details>` at the end, MR links are lifted into the header, diagrams land after
the answer text. Diagram kinds are `flow | bars | matrix | svg`; there is no
timeline kind, and a declared diagram whose title words reappear in an ASCII
figure of `report.md` is dropped with a warning — one carrier per shape.

Before each emit/run the previous pair is archived into `<task>/reports/<ISO-ts>/`.
The pi session files archived alongside are COPIED, never moved or deleted —
they are the agent history now.
Artifact responses stream from disk (`createReadStream`): resolution is
stat-only and never buffers the file, and the source/mtime/warning headers are
computed before the first chunk. The tar.gz archive route is the deliberate
exception — it materialises buffers.
The engine's collection is synchronous; the manager run is tracked by an
issue-level `manager` step_runs row, and `running` is its in-flight signal. The
manager can only write fresh files. While the root is empty, `/result` serves the last completed iteration's
snapshot with `x-artifact-source: iteration-snapshot`; from the root it is
`root`. `/report/status` answers from the newest issue-level `step_runs` row, and
a `running` row whose session is gone is closed as `failed`. `POST
/report/reembed` rebuilds the page from the existing markdown without touching the
authored files.

**Detectors.** Model-leak detection scans the authored files only: the exact id
of the run plus a narrow pattern layer for a foreign id, both surfaced through
`warnings` in `/report/status` and the `x-artifact-warning` header. Reading
`reports/**` or `.iteration-results/**` during the run adds `anchored on previous
report: <path>` to the same channel; the run is never blocked. The pattern layer
is computed on read, so it survives a restart; only the exact-id layer is
process-local. `observedModel` reports the model the session actually named;
`running.step_status.model: null` honestly means "none requested, system model".

**Requested model** has one source for both entry points (`managerModelFor`):
the issue's explicit `step_models.manager`, then the iteration's merged
`step_models.manager`, else the iteration model; thinking resolves the same way
through `managerThinkingLevelFor` (no iteration-thinking fallback). The run
card's summary is the manager's Russian `## Итог` section of `report.md`
(capped by `briefSummary`), falling back to the engine summary when the section
is absent.

### Chat with the task manager

A modal in the report section lets the user ask questions about the task. Each
question spawns a fresh read-capable manager (`IssueRunKind.managerAsk`, tools
`read`+`bash`, skill `task-manager`): the step texts, verdict, MR links and
`TASK-NOTES.md` are inlined into its prompt, and it may read repository files
to ground the answer. Answers are in Russian, brief and verdict-first; the
manager reads and analyzes — code edits, builds and tests stay with iteration
steps. Chat never changes the task status, and one ask per task runs at a time.
The chat opens in the same full-size session modal as any step run: every turn
renders through `SessionView` with its tool calls and the session stats bar.
The whole chat is ONE pi session with a constant id per issue
(`issue.<issueId>.manager-ask`); the frontend fetches it and splits turns at user
messages, so the history survives reloads as full sessions, not just answer
text. The chat row keeps question/answer/status and the session id — no
transcript column. A turn with no session falls back to the answer text.

The manager can propose a new iteration (`propose_iteration` with a context
brief) — when the user asks for more work or the answer shows the task is not
done. The proposal reaches the user as the usual inline confirm question
(«Да»/«Нет»): «Да» creates the next iteration with the proposal as its context,
«Нет» creates nothing. An unanswered proposal survives a page reload — the chat
endpoint hands it back and the same confirm question re-appears; once answered it
never re-opens, and an unanswered proposal expires after an hour. Durable facts
learned in the conversation are appended
to `TASK-NOTES.md` (`append_task_notes`) — the shared task memory the step
agents read across iterations.

## Issue-level runs

The task manager (`report` step label) and `devops` are not pipeline steps: they
live in `step_runs` with `iteration_id = NULL` and `issue_id` set, `attempt` =
previous runs + 1, and are registered under the addresses
`issue.<issueId>.manager` and `issue.<issueId>.devops`. Partial unique indexes hold the uniqueness in both
shapes, because SQLite treats NULLs in a `UNIQUE` index as distinct. Their live
session is steerable through the same control routes as a step
(`/iterations/:id/{control,prompt,abort,message}`), and `GET
/issues/:id/{report,devops}/run` returns the stored `StepRunWithLog`
(stdout/stderr tails, `sessionId`, questions, stats), which is how the UI
restores the output panel after a reload — the transcript itself is fetched from
the pi session file («Session history» above). A devops run with no transcript of
its own answers with the previous real devops run's `sessionId`.

`PUT /issues/:id/repositories` replaces the repository list of an idle task. The body
is the whole desired list. A row carrying an `id` updates that stored row, and the
columns the payload omits for it keep their stored values (so `create_mr`, edited by a
different control, survives). A row without an `id` is inserted. A stored row whose
`id` the body never mentions at all is deleted — that is the only way to remove a
repository. `repository_url` of an existing row is immutable: a different repository is
a delete plus an insert. The answer is `200` with the updated issue, which reports the
stored state; cloning, dependency install and the DevOps run below happen in the
background and never change the status code.

The background apply announces itself in `step_runs` before it starts cloning: one row
with `context = 'repos-edited'` and `iteration_id = NULL`, created `pending` and closed
with the outcome (`success`, or `failed` with the message), so a second edit cannot start
a parallel clone of the same task, and a clone or install failure always has somewhere to
be recorded. Each progress event touches that row, so a long dependency install does not
look orphaned to the gate below. When the DevOps agent runs it adds its own row as usual,
which means one edit can leave two `repos-edited` rows: the apply and the agent.
`workspace_progress` events carry the repository name, so a failure points at the row that
failed rather than at the task in general.

Before writing, the route refuses to race work that is actually alive: `409` with
`code: "busy"` while an iteration is `running | preparing`, or `pending` and last touched
less than two minutes ago; `409` with `code: "devops_active"` while a DevOps run owns the
workspace — in-process, or a `pending`/`running` `step_runs` row whose `updated_at` is still
fresh, because the session heartbeat is what makes freshness mean "alive" there. A finished
row does not block, however recently it was written. Freshness — `isSessionStale` with `SESSION_STALE_MS` — is the release valve,
not
the status of the issue: a prepare that died can park an iteration in `pending`, a killed
backend parks the apply row there, and either would otherwise lock the list forever, while
an issue can equally be `failed` with a run of it still writing. Because the branch check
reaches the network and can take seconds, the same two gates are re-checked immediately
before the write transaction.

The gates are evaluated in that order, so a body that is wrong in two ways
reports the busy one: any accepted change to `bootstrap_enabled` or `dev_server`
schedules a DevOps run, and while its marker is fresh every further `PUT` answers
`devops_active` instead of the
`duplicate`/`path_collision`/`multiple_dev_servers` the same body would get later
— for the operator, the list cannot be saved twice inside the two-minute window,
whatever the
second body contains. The `200` body is also older than its own effect: taking the
entry point off answers with the port and pid it is in the process of stopping,
because the stop
runs after the response, and only the following `GET` reports the pair as null.
Rehearsing
either through the API needs the subject created with `run_immediately: false` —
`POST /issues` starts the pipeline unless the key says otherwise, and a draft that
got as far as
a running iteration is busy by the rule above.

Row-level mistakes are `409` with a code, so the UI can point at the offending row:
`duplicate` for a repeated `repository_url + base_branch`; `path_collision` for two
rows that would clone into one directory — including two branches of the same URL,
because one clone directory cannot hold both — the directory name being computed by the
same helper the workspace uses, `extractRepoNameFromUrl`; `unknown_branch` when
`git ls-remote` does not list the branch; `multiple_dev_servers` when more than one row
asks to be the entry point. `400` covers an unknown `repositories[].id`, an attempt to
change `repository_url`, a URL that yields no directory name, and `dev_server: true`
without `bootstrap_enabled` — the entry point is started from the `DEV_SERVER.sh` that
only a DevOps run writes.

Saving an unchanged list is not a no-op when a checkout is missing: the rows stored for the
task whose directory has no `.git` are transferred again, which is how a clone killed by a
timeout is recovered without touching the rest of the list. Nothing is deleted, dependencies
are not reinstalled and no agent is started — instructions and the dev server come from the
next iteration or a real edit.

After an `unknown_branch` the edit dialog re-reads the branch lists of the rows it knows and
says how many came back ("Перечитано N из M"); a row whose repository is unreachable is
counted as not read rather than silently kept. If a dev server cannot be restarted — the
port window is exhausted, or `DEV_SERVER.sh` is missing or not executable — the task list and
the header stop showing a port that is not there, and the reason is recorded as a closed
DevOps step row, so it is still readable after the page is reopened. The DevOps panel shows
that reason as a warning beside the idle state ("Не удалось перезапустить dev-сервер: …"),
with the time it happened; it is not a run status, and the run log stays unavailable because
no run took place. The same applies to a failed background apply. The panel labels the marker
by its own status: a skipped one reads «⏭️ DevOps пропущен: …» in grey, a failed one keeps the
per-context failure sentence; a marker whose status the frontend does not know is read as a
failure, and a marker whose context it does not know is not shown at all. A later successful
automatic action clears the warning — the panel reports the newest marker, not a history.
A successful *manual* DevOps run does not clear it: the warning is about the automatic action,
and it stands until the next automatic one succeeds. While a real run is in flight the warning
can appear beside it, because the two describe different things.

`dev_server` is read **per row**: a row that omits the key keeps its own stored flag, so
a client that sends `dev_server: false` on one row cannot silently clear the entry point
of another. The other rows are un-flagged only when the body names an entry point
explicitly (`dev_server: true`), or when the stored entry row was itself unset or
deleted. Zero flagged rows is a valid list and means "stop the dev server". A new row's
branch is verified against the remote before the write, so a typo never reaches a clone.

`dev_server` is the entry point of the issue's dev server and the only source of truth
for it: the flag lives on `issue_repositories`, the partial unique index
`issue_repositories_dev_server_unique` keeps at most one row per issue flagged, and
every read of the entry point comes from the database. Migration seeds it from the
first bootstrap row, so existing tasks keep behaving exactly as before. In
`POST /issues` and in the draft edit path of `PUT /issues/:id` an explicit `dev_server` in the body
wins: the first bootstrap row is picked only when no row sends the field, which also
makes "a task with no dev server" expressible at creation time.

`PUT /issues/:id` with a body whose only field is `title` renames the task at any
status, even when iterations exist. The bypass keys off the raw request body: an
extra key — even one the validator would strip — makes the body non-title-only, so
`PUT {title, anything}` on a non-draft answers `409` again. Every other body keeps
the draft-only gate:
`409 'only draft issues can be edited'` for a non-draft task, and the
`'issue already has iterations — not a draft'` conflict once an iteration exists.
Title validation is shared with `POST /issues` (`issueTitleSchema` in
`backend/src/validation.ts`): trim, non-empty after trim, at most 200 characters,
`400` otherwise. A rename changes only `title` and `updated_at` — there is no rename
journal, history or event. A running iteration keeps its launch-time title snapshot;
a queued (`pending`) iteration reads the title live at dequeue, so it picks up the new
name. Workspace paths are id-based, so nothing on disk moves. Already written reports,
branch names, MR titles and jira markdown keep the old name — only subsequent
iterations and prompts use the new one, and nothing is rewritten retroactively
(the gate invariant: DESIGN-NOTES §4).

`POST /issues/:id/devops` restarts the preparation for every repository with
`bootstrap_enabled` (NULL counts as enabled) and an existing clone; it deletes
the old `RUN_INSTRUCTIONS.md`/`DEV_SERVER.sh` first, so a failed agent cannot
inherit a previous success, and records `run_instructions_status` =
`generated | failed`. A second start while one runs answers `409`.

## Live view and pi control

Each step is a live steerable `pi --mode rpc` session (`RpcPiRunner`, transport
`docker | local`) tracked by `InMemoryStepSessionRegistry`. Every SSE stream opens
with `: connected`. `SSEEvent` is `{ type, issueId, iterationId?, stepRunId?,
stream?, data, ts }` with types `log`, `step_status`, `step_event`,
`iteration_status`, `workspace_progress`, `issue_deleting`, `issue_deleted`,
`container_stats`. `step_event` carries the raw pi live event as JSON
(message/tool/turn/compaction/retry/queue events, `extension_ui_request`, …) —
pi's format is the contract, there is no translation layer. A small set of
domain signals with no pi-native source (`usage`, `stats`, `notice`,
`answer_model`, `question_answered`, the synthetic needs-input `question`) rides
the same channel; a live `stats` event per ~3 s feeds the footer, and after
`agent_settled` the runner adds `SessionStats` to the step result.

Control: `GET /iterations/:id/control` is a snapshot (`state`, `models`,
`thinkingLevels`, `commands`), `POST` takes a `SessionCommand`, `POST
/iterations/:id/prompt` sends a prompt with `mode` as the streaming behaviour.
Built-in slash commands (`/compact`, `/model`, `/thinking`, `/name`, `/new`) are
intercepted and translated into RPC commands, because pi does not execute them
through `prompt`; commands a client must handle itself (`/cwd`, `/resume`,
`/reload`, `/help`, `/copy`) come back as `handled` no-ops.

**Questions.** Extension UI requests arrive as `extension_ui_request` and become
an SSE `question`; the answer goes back through
`POST /iterations/:id/ui-response`. While a question is open the issue sits in
`question`; Escape closes the modal without answering and leaves the question as
a clickable banner. A question is eligible for active statuses and for
`needs_input`. Only the interactive refine may park `needs_input` (a `blocked`
result); when it does, the runner emits a `question` event carrying the blocker
`summary` (`parkNeedsInput` in `iteration/runner.ts`) so the park is never silent.
No other step parks — budget exhaustion or an irreversible decision ends
terminal `failed`, and a plan-level blocker re-plans autonomously. The `question`
tool is gated to interactive refine: `pi/extensions/question.ts` registers it
only when `PI_SKILL_ALLOW` is unset (interactive) or contains `refine`, and never
when `PI_REFINE_AUTONOMOUS=1` (an autonomous re-plan). Answering a parked
`needs_input` question — `ui-response` finds no live session — resumes the
iteration through `resumeNeedsInputIteration`
(`backend/src/workflow/iteration-resume.ts`): it re-runs from the parked refine
with the answer as feedback, reloading `plan.md` and the refine execution plan.

**Rounds.** The refine step asks a whole grilling round through the `round`
extension tool (`backend/src/pi/round-extension.ts`, loaded for refine via
`roundStep`): one pre-filled editable round, one answer, returned keyed by
question (`Q1: …`); a non-round `editor` request renders a single textarea (see
DESIGN-NOTES §3).

**Abort** always answers `ok`: it cancels the live step or, with no session,
drives the iteration to terminal `cancelled`.

**Session history.** Agent history is pi's own session JSONL, not a DB blob: pi
writes its files under `<sessions root>/issue-<issueId>/` (retro runs under the
retro sessions root), and the engine writes nothing. The UI loads history on
demand when a session is expanded — `GET /step-runs/:id/session`,
`GET /retro/:id/session`, `GET /issues/:id/manager/chat/session` stream NDJSON
with `x-session-source: live|archive` — and releases it on collapse/unmount.
One interpreter (`frontend/src/components/session-view/pi.ts`) folds pi session
entries and pi live events into the render model; unknown pi event types pass
through for forward compatibility. Legacy DB transcripts were converted to pi
session files by a one-time migration (`backend/src/pi/session-migrate.ts`,
applied 2026-12-25). Questions and notices persist in their own tables
(`step_questions`, `step_notices`), so the question feed survives a reload;
answered ids come from `question_answers`.

## Publishing

For every repository marked `create MR`, a successful `pr` step commits the whole
working copy as one squashed commit `feat: <task title>`, pushes it and opens or
refreshes the MR with the title and description from the step result — one
`merge_requests[]` entry per repository, matched by `repository_url`.

The branch pushed is the task's own branch (`issue_repositories.branch_name` —
the one the checkout works on). The target is the base of the MR already open for
that branch: `findOpenMr` searches by head alone and returns the base it found.
With no MR open yet the target is `repositories.default_branch`. Only when the
task branch IS the target (nothing to merge) does the engine publish a generated
`feature/<slug>-<suffix>` branch instead. The squash is taken against
`origin/<target>`, so the MR carries the whole task, not one iteration. An
existing MR is refreshed in place (best effort: a failure is logged, never
fatal); a new one is opened `head = pushed branch → base = target`.

Pushing is the engine's alone: a guard blocks `git push` for every step and
every subagent child; committing, tagging, building, testing and MR reads are
not blocked (see DESIGN-NOTES §17). A brief that orders a step to push is a plan
defect the refine gate rejects (`engineOwnedPlanProblem`).

The commit uses an explicit identity
(`GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`, default
`buran <buran@localhost>`), because the container has no git
config. Everything is published only when a `pr` step exists and passed; a
pipeline without it leaves the result as files.

Hosts: GitHub, GitLab, and two Bitbucket APIs — Server/Data Center
(`/rest/api/1.0`, `scm/`, project key) and Cloud (`api.bitbucket.org/2.0`). The
host is resolved from the repository URL, never rebuilt from a PR link. Review
comments are fetched per platform, paged, with a page cap that fails loudly
rather than returning a partial list.

## Test account

A per-repository, human-owned value (`repositories.test_credentials`, written by
`PUT /repositories/:id/credentials`). Agents only read it: it reaches the
`resolve` (solo and staged, workers included), `devops` and `test` prompts as
`{{CREDENTIALS}}`, and every prompt that receives it forbids copying
the password into the step result, a narrative, a screenshot, the report or the
run instructions. `review` gets none: it runs nothing. With an account the tester must log in and verify against the
real stand; without one a mock is allowed but has to be declared in `summary`,
with the scenarios that depend on it named and their findings kept at
`low`/`info`. When nothing else can judge the change, the verdict is `fail` with a
`critical` finding.

## Model choice

`GET /models` reads `MODELS_JSON` and answers `[{ id: 'user-default', name:
'Default' }]` when it is empty or broken. The catalog is chat-only: pi 1.11.0
`type: classifier`/`image` entries in `models.json` (codemode decision/image
models, e.g. provider1's `decision-model`) never reach the selectors. A chosen `model` is stored on the
iteration and passed to the pi runner; the manager run resolves its model through
`managerModelFor` instead (see above). Steps without an explicit model get
catalog-checked per-step model and thinking defaults at iteration creation
from the saved settings row (`GET/PUT /settings/step-models`, edited in
Settings «Модели шагов по умолчанию»); the same row holds defaults for
`devops` and `manager` — the devops default reaches workspace prepare through
`iterationPrepareDeps` (the single chokepoint for start and resume), the
manager default is merged into the iteration's `step_models` and read by
`managerModelFor`/`managerThinkingLevelFor`. Precedence, catalog checks and
fallbacks are in DESIGN-NOTES §2. Settings is plain per-step selects plus Save —
no built-in preset. The new-task form pre-fills from the saved defaults once
the defaults query resolves (the devops selectors included); user edits win,
and editing an existing task never pre-fills defaults. The iteration form
pre-fills the same way, with the issue's own `step_models`/`step_thinking_levels`
layered over the saved defaults — the same precedence the server merges with,
so submitting the untouched form keeps the task's models. Thinking options mirror pi's TUI: `thinkingLevelsFor` offers the full
`ThinkingLevel` list for every model and the chosen level survives model
switches — a model's `thinkingLevelMap` only translates the level at request
time.

Child-agent models are configurable too: the same settings row holds
`child_models`/`child_thinking_levels` for the five children (viewer, recon,
worker, standards, spec), edited in Settings «Модели детей по умолчанию». Unset
inherits the calling step's model; a configured model absent from the local
catalog also falls back to inherit (portability across providers). The viewer
role requires a vision-capable model — picking a text-only or absent one is a
settings error (400), and the selector marks non-vision models. The roster is
re-rendered from the settings on save and at startup (DESIGN-NOTES §11).

A codemode classifier (`decision-model`) backs two advisory pilots: resolve's
self-reported `changeClass` is independently checked against the git diff (a
high-confidence mismatch raises a warning, never overrides the skip contract),
and the image-guard routes closed visual questions to inline image classification
instead of spawning a vision child. Both degrade gracefully when no classifier is
configured (DESIGN-NOTES §11).

## Backend supervision and memory

`bin/flight.sh` (the shared library behind the `buran` verbs) runs the backend under a bash supervisor:
`NODE_OPTIONS=--max-old-space-size=4096 --heapsnapshot-near-heap-limit=1`,
restart backoff 1→2→4→8 s (cap 8, reset after ≥60 s uptime), the log appended
across crash-restarts with `=== backend pid N exited code=C uptime=Us — restart
in Ns ===` markers. `buran-backend.pid` holds the supervisor pid,
`buran-backend-child.pid` the child. A near-limit heap snapshot lands in
`backend/Heap.<date>.<pid>.<seq>.heapsnapshot`.

The two measured OOM paths are closed: artifact responses stream instead of
buffering, and every SSE subscriber goes through one backpressure guard (120 s
grace for an unread client, cancelled on drain, plus a 32 MB buffered cap).
A minimal memory logger (`backend/src/observability/memory-log.ts`) writes one
JSON line every 30 s to `/tmp/buran-backend.mem.log` (heapUsed, heapTotal, rss,
external, arrayBuffers, activeHandles), rotating at 5 MB with two files kept.

## UI

Screens: new task, task list, task detail, repositories, tags, settings. Every
screen shares one content width (`max-w-4xl`), routes are History API without a
hash, and the header holds the «Задачи» / «Репозитории» tabs plus a contextual
«+».

The task page is composition only (`views/TaskDetail.tsx`): a header card with
status, repository preparation (`repo-status`), MR links and the artifact
actions; the iteration island; and per-stateful-concern hooks in
`views/task-detail/`. A running step shows the live session (message deltas folded into one growing
block per content index, not one line per token); a finished one shows the status
chip and the parsed summary. In staged mode the active `resolve` card gets tabs per
agent (worker 1..N, stage lead, final lead). Run output and transcripts live
behind «Развернуть» in one shared modal frame (`components/ModalShell.tsx`), and
every run kind renders through `components/RunOutcome.tsx` — a new kind is a
`prefix`, not a fourth renderer.

The task header's title carries a pencil button (`task-detail/TaskTitleEditor.tsx`)
that opens an inline text input prefilled with the current name. Enter or ✓ saves,
Esc or ✗ cancels, and clicking outside the editor cancels — blur never saves. Tab
into the ✓/✗ buttons keeps the editor open and both buttons work from the keyboard.
The input and both buttons are
disabled while the save is in flight; on error the editor stays open with the user's
text and the message. A client-side hint flags an empty-after-trim name or one over
200 characters. Renaming is available at any task status and lives only in the detail
header — the tasks list has no rename affordance. Saving sends a title-only
`PUT /issues/:id`; on success the client invalidates the issue and issues-list queries
(no optimistic update), and SSE carries no title (see DESIGN-NOTES §4, §8).

The artifacts modal (`components/ArtifactsModal.tsx`) is a tree, not a flat list:
folders collapse and each row carries the file count and byte total of its subtree,
a search box filters by path substring (every word must appear somewhere in the
path) and auto-expands what it matched, and the folder of the selected file stays
open when the search is cleared. Root folders come before root files, and
«развернуть всё» renders every row without a perceptible stall.

The inline attachment lists (`components/IssueFilesList.tsx`, under the task
header and in every iteration card) carry the same idea in one line: a filter box
matches the file name and its path, case-insensitively, shows `N из M`, and says
«Ничего не найдено по «…»» instead of leaving an empty block. Counts of files use
`formatFileCount` (`lib/format.ts`) so the Russian ending follows the last digits:
`1 файл`, `2 файла`, `11 файлов`, `2531 файл`.

A finished run is hydrated once per `(runId, updatedAt)`, not on every poll: the
key lives in `hydrateLaggingRun`, is marked when the fetch starts and released if
it fails, and is cleared when the panel resets. Workspace preparation repaints
the task when it finishes (`ready` or `error`), because the transfer creates the
task folder before the first byte.

The repositories editor is two files — `RepositoriesEditModal.tsx` (frame) and
`RepositoriesEditor.tsx` (rows) — with pure helpers in `task-detail/format.ts` and
fixed text in `task-detail/constants.ts`.

Statuses shown by the UI come from `shared/src/status.ts`: `TaskStatus`,
`StepRunStatus`, `StepReportStatus`.
