# Revision: topology and prompts in the light of subagents

Status: **historical revision.** Live topology: `DESIGN-NOTES.md` §11 and
`FEATURES.md` §Delegation. T3 instance 1 and the read-only part of instance 2
are enforced in code (`READ_ONLY_CHILD_EXCLUDES`, read-only rosters for
refine/pr). The two remaining leftovers are closed in code: the devops
tracked-source audit gate (`DESIGN-NOTES.md` §12) and the PATH kill guards
(`bin/guards/`, same section).

> **Superseded: the report agent is now the task manager.** The slow opt-in
> report agent has been replaced by the «менеджер задачи» — a fast, write-only
> task-attached agent outside the pipeline (`IssueRunKind.manager`; live design:
> `DESIGN-NOTES.md` §6). Every `step-report.md` citation below is evidence about
> the OLD prompt, kept as a historical record rather than a live pointer.

## 0. Verified facts this revision stands on

Measured or read from source, not assumed.

> **Superseded on pi 1.9.0.** The subagent extension no longer passes
> `--no-extensions --no-skills`, so a child inherits discovery: with the current
> flags `ir-recon` declares 13 tools and `ir-worker` 14, both including
> `codemode` (read from `sections.tools`). The two rows below describe the old
> fork. Live truth: `DESIGN-NOTES.md` §11, which also records what
> `--no-extensions` would cost.

| Fact | Evidence |
| --- | --- |
| A child's entire toolset is `read, bash, edit, write` | live `worker` child asked to list its own tools |
| No codemode, no MCP, no skills, no pi-lens, no memory in a child | same call: `SKILLS: no`, `MCP: no` |
| Depth 1 is physical: a child has no `subagent` tool | same tool list |
| Children run `--no-extensions --no-skills`; `--no-mcp` is NOT passed | `pi/extensions/subagent/index.ts:412-417` |
| `--tools` is passed only when the definition declares tools | `index.ts:427`; `worker.md` declares none |
| A child inherits the caller's model and thinking level | `index.ts:420-422`, `inheritsDispatchConfig` |
| Read-only for `review` is an **extension loaded into the parent** | `backend/src/pi/rpc-spawn.ts:123` → `read-only-extension.ts:476` |
| Project-scope children are discovered at `<dir>/.pi/agents`, walking up from cwd | `agents.ts:116-126`; `CONFIG_DIR_NAME = .pi` (confirmed by running node) |
| The engine spawns step agents with `cwd: agentWorkingDir` | `backend/src/workflow/iteration/step-execution.ts:112` |
| Project-agent confirmation cannot hang an autonomous run | `index.ts:702` requires `ctx.hasUI`, absent in RPC |
| No prompt anywhere mentions subagents or delegation | two exhaustive inventories over `prompts/` and the builders: zero hits |

## 1. Topology

### T1. Two mechanisms now do the same job at different prices

`step-refine.md:109-115` sends a change that outgrows one working set to ordered
`stages`. At `worker_count = 1` a stage is a **sequential full agent**: measured
571 MB / 5 processes, ~22.5k input tokens of engine system prompt, MCP and skills
loaded. A child gives the same sequential context isolation at a measured 137 MB
peak with four tools.

The sizing rule therefore routes working-set overflow to the expensive mechanism.
This is the main actuality defect the new tool exposes.

### T2. Stages are not obsolete — their justification changes

What a stage buys that a child cannot: the step's skills
(`tool-policy.ts:20-44`: `clean-code`, `tdd`, pi-lens for resolve; `clean-code` +
pi-lens for review), MCP, the engine system prompt, per-stage resume, and the
file-ownership map. A child has none of these.

So the reason to choose `stages` shifts from *"isolate context"* to *"needs
capabilities, resumability, or parallel independent parts"*. Context isolation
alone is no longer a reason to pay for a stage.

### T3. Policy does not propagate to children — systemic, three instances

Status: closed. Instance 1 and the read-only part of instance 2 are enforced by
`READ_ONLY_CHILD_EXCLUDES` and the read-only rosters; the devops source ban by
the post-step tracked audit; instance 3 by the PATH kill guards. See
`DESIGN-NOTES.md` §12.

Same class as the already-fixed `excludeTools` loss: a rule attached to the parent
process, silently absent in the child.

1. **Read-only.** `step-review.md:34` promises the harness rejects executing bash.
   The harness is an extension in the parent; children load no extensions. A
   `worker` child in a review step has bash and write and can mutate the working
   copy the step promises to leave untouched.
2. **Write whitelists are prose, not enforcement.** `step-refine.md:7` (only
   `plan.md` and the result file), `devops.md:499` (source stays as it is),
   `step-report.md:138` (writing forbidden). A bash+write child never sees them.
3. **Shared-container bans.** `devops.md:519-530` forbids `pkill`/`killall`/
   `fuser -k` and signals without a pid file. A child "cleaning up" a port would
   violate exactly this.

Note `room_*` is safe by construction: children load no extensions, so the room
tools do not exist there.

### T4. Accounting and observation now cover children — unlike rooms

`DESIGN-NOTES.md:159-162` justified banning `room_*` because a peer hand-off sat
"outside the iteration's one-agent-at-a-time accounting" and nothing would
"observe or time it out". Subagents differ on both axes: usage is returned and
folded into session totals, and the child lives inside the parent's tool call, so
it is observed through `tool_use`/`tool_result`.

**Open, unverified:** whether a long silent child trips the parent's stall guard
(`DEFAULT_AGENT_STALL_TIMEOUT_MS = 15 min`). Not measured; do not assume either
way.

### T5. The stream budget is the provider's, not the executor's

A parent blocked in a tool call generates nothing, so it occupies no stream while
its children work. Peak streams are therefore **executors × child cap**, not
executors + cap.

`provider1` measured 1→61.6, 2→114.2, 3→166.7, 4+→220.4 tok/s aggregate: it
saturates at four concurrent streams, and streams beyond that split the same pipe
without adding throughput. The engine therefore divides that measured capacity
between the executors running at once — `childConcurrencyFor(executors)` is
`max(1, floor(4 / executors))` (`backend/src/pi/child-concurrency.ts`):

| executors | child cap | peak streams |
| --- | --- | --- |
| 1 | 4 | 4 |
| 2 | 2 | 4 |
| 4 | 1 | 4 |

Only a stage's workers run concurrently, and their count is known once refine has
declared the plan (`runWorkersParallel` passes `jobs.length`). Every other spawn —
refine, review, test, pr, manager, devops, a stage coordinator, the final lead — runs
alone and gets the full four. Capping those bought nothing and cost wall-clock.

RAM is why the cap is not simply lifted: a full child peaks at 524 MB and a step
agent at 571 MB against a 9934 MB container, so four executors each delegating four
children would ask for ~10.7 GB. Dividing keeps the peak inside the measured
envelope at any topology.

`worker_count` on the card is therefore a ceiling on **executors**, not on streams.
Outside the engine the variable is unset and concurrency is upstream's `4`: an
interactive session has no declared budget and a human waiting on wall-clock.
Verified both ways with two sleeping children — the tool's own progress reaches
`2 running` unset and never exceeds `1 running` at `1`; in the assistant's own
session two 12 s children overlapped for 11.59 s of a 12.42 s wall-clock.

## 2. Prompts — six systemic classes

The per-file audit is condensed in §3. The classes matter more than the instances.

**L1. Tooling claims injected everywhere are false for a child.**
`SHARED_FRAGMENTS = ['step-scope.md','capabilities.md']`
(`fragments.ts:218`) goes into every step; `lens.md` into every code step;
`{{SKILL_ROUTING}}` into every stage role; `CODEMODE_DIRECTIVE` into the system
append. Verified: a child has none of these tools.

**L2. "Above/below" deixis.** Roughly twenty places point at engine-prompt blocks
— the brief, Targets, previous-round feedback, the measured working-copy digest,
Verification mode. A child structurally cannot see them. A self-contained brief
with absolute paths was already decided (Q10б/Q11б) but no prompt implements it.

**L3. Deliverable ownership is inverted for a child.** `fragments.ts:239` says "do
not paste the plan, the report, or the diff into chat instead of writing it" — for
a child, return text **is** the correct deliverable, so the system append forbids
the right behaviour. Every `.issue-step-result.json`, narrative and stage outcome
is single-author; a child writing one forges a hand-off.

**L4. Anti-delegation prose now contradicts a legal move.**
`stage-prompt.ts:137,190` "perform the task YOURSELF"; `resolve-stages-solo.md:2`;
`step-pr.md:3` "the only author"; `output-contract.md:46` "Resolve it yourself";
`step-report.md:133` "reading the repository yourself". Written when delegation
was impossible; now they read as bans on something useful.

**L5. Delegation vocabulary is absent.** No prompt says the tool exists, when to
reach for it, what to pass, or what comes back. The capability is invisible to
every step agent today.

**L6. The image rule is missing where it pays most.** `step-report.md:379-385`
requires a caption stating what each screenshot proves; resolve reads PNGs
directly — the measured cause of the 27-minute iteration (72.8 → 25.7 tok/s).
`viewer` exists and no prompt names it.

## 3. Per-file audit (condensed)

Classes: **B**reak (names a tool the child lacks), **M**islead (assumes
parent-held context or non-inherited prohibition), **R**eword (ownership /
YOURSELF prose).

| File | Classes | Representative line |
| --- | --- | --- |
| capabilities.md | B, M | :3 prefer `codemode`; :20 web-search MCP |
| lens.md | B, M | :3 "pi-lens tools are in this session"; :6 forbids grep fallback |
| output-contract.md | R, M | :46 "Resolve it yourself"; :1 result file ownership |
| resolve-tdd.md | M | :9 assumes the child holds the plan |
| stage-outcome.md | R | :3 stage hand-off is the stage agent's file |
| step-resolve-single.md | M, R | :10 "the task brief above"; :17 narrative |
| step-scope.md | M, R | :8 review runs nothing; :16 "whoever can prove a defect files it" |
| step-review.md | **B**, M, R | :34 harness read-only guarantee false for a child |
| review-standards.md | M, R | :8 spec sources are parent-held; :66 narrative |
| retro.md | B, M, R | :56 `memory_write`/`memory_forget`; :29 `skill(...)` |
| step-pr.md | B, M, R | :79 `{{PR_SKILL}}` invisible; :3 "only author" |
| step-refine.md | B, M, R | :72 `round` tool; :198 engine inlining assumption |
| step-test.md | M, R | :6 verdict file; :86 screenshot paths relative to child cwd |
| devops.md | M, R | :519-530 kill/port bans; :499 write whitelist |
| step-report.md | B, M, R | :41-52 memory tools; :138 no-write; :379 captions |
| resolve-stages-final.md | B, M, R | :19 skill routing; :30 memory entries |
| resolve-stages-lead.md | B, M, R | :21 skill routing; :27 worker summaries |
| resolve-stages-solo.md | B, R | :2 "the whole stage is yours" |
| resolve-stages-worker.md | B, M, R | :27 file-disjointness; :32 commit/push ban |
| severity.md | — | no findings |
| fragments.ts | B, M, R | :218 shared fragments; :239 deliverable directive |
| step-prompt.ts | B, M, R | :172 lens wiring; :92 build/tests text injected into review |
| stage-prompt.ts | B, R | :52 resolve fragments; :137/:190 YOURSELF |
| downstream.ts | R | :63 "your own verification is the FINAL gate" |

One extra defect found while auditing, independent of delegation:
`step-prompt.ts:92` injects "Run the repository's own build and tests" into the
**review** prompt (`:204`), where the harness blocks execution. The step is told
to do what it is forbidden to do.

## 4. Decisions taken

- **Q24** The engine owns its children: it writes them into the working folder's
  `.pi/agents/`. The generic set stays in dotfiles for interactive use.
- **Q28 = (в)** Children are not uniform. Tool policy is per child: the full set
  where the step permits writing, a restricted set where the step forbids it.
- **Q30** The default `agentScope` comes from an env var the engine sets, so a
  step's roster is a fact rather than the agent's choice. `discoverAgents` with
  scope `project` loads no user-scope agents (`agents.ts:132`), so `worker` is
  *absent* from a review step, not forbidden by prose.
- **Q29 deferred.** A read-only child has no bash, so the guard is unnecessary.
  Trigger to revisit: a review child that must run linters itself.
- **Q26** The sizing rule is to be rewritten now that the audit is complete:
  working-set overflow goes to delegation; `stages` remain for capabilities,
  resumability and parallel independent parts.
- **Q27** still open: a delegation fragment plus rewording the YOURSELF prose.

## 5. Verified child toolsets

Read from `sections.tools` of the system message — the declared toolset, not a
model's account of it. The counts below are historical: on pi 1.9.0 the same
flags declare 13 tools for read-only and 14 for worker, because pi-lens starts
its situational tools inactive and deferred MCP tools are never declared.

| Child | Flags | Actual tools |
| --- | --- | --- |
| read-only | `--tools +grep,+find,+ls` + the exclude list below | `read, codemode, grep, find, ls, skill`, 7 pi-lens tools, `memory_read/search/status`, 3 `mcp__web_search__*` — 19 total |
| worker | `--exclude-tools subagent,room_*,question,round,goal_*` | the full set: read/bash/edit/write, codemode, skill, 8 pi-lens, memory, scratchpad, web-search and chrome-devtools MCP — 30 total |
| viewer | `--tools read` | `read` |

The read-only exclude list: `bash,powershell,write,edit,ast_grep_replace,agent-browser,`
`mcp__chrome_devtools__*,pi_lens_activate_tools,memory_write,memory_forget,memory_restore,scratchpad`
plus the mandatory `subagent,room_*,question,round,goal_*`.

Three consequences:

- `grep`, `find`, `ls` are **not** in the default selection (`cli.md:132` lists
  only read/bash/edit/write), so the additive form `+grep,+find,+ls` is required.
  Plain names replace the whole selection and would drop pi-lens.
- The fork must support an `excludeTools` frontmatter field: `AgentConfig` has
  only `name`, `description`, `tools`, `model` (`agents.ts:11-19`).
- Read-only children must exclude `mcp__chrome_devtools__*`, `memory_write`,
  `memory_forget`, `memory_restore`, `scratchpad` and `pi_lens_activate_tools`.
  The engine's read-only guard blocks browser tools by pattern and executing bash
  **in the parent process**; children do not load it, so without these exclusions a
  review child could drive a browser, evaluate JS, and rewrite shared memory.
  `pi_lens_activate_tools` can dynamically activate `ast_grep_replace`; whether
  `--exclude-tools` catches dynamic activation is **unverified**, so it is excluded.

**Correction.** An earlier measurement in this work reported no `mcp__*` tools and
concluded the web-search claims in `capabilities.md:20` and `devops.md:7` were
false. That was a measurement artifact: the tool list was read from the first
system message, which is emitted before MCP servers connect and before package
extensions declare their tools. Re-measured from the model's own tool list at call
time, both variants have web-search **and** chrome-devtools MCP, memory tools and
goal tools. Those prompt claims are true.

Cost, measured: lean child 131 MB / 1 process / 3.0 s; full child 524 MB / 5
processes / 4.4 s. A read-only child carrying pi-lens costs the full amount,
because pi-lens starts an LSP. Two pi-lens instances sharing one workspace cache
have **not** been measured for contention.

Implementation status: **all of it is in place.** The fork changes are verified by
live invocation — `excludeTools` frontmatter, the mandatory exclusions, the
`PI_AGENT_ROOM` strip, `--approve`, the `PI_SUBAGENT_SCOPE` default, and
process-group cleanup of children. The engine-side roster, the delegation
fragment, the sizing rewrite and the image hook are written, tested and committed;
see `DESIGN-NOTES.md` §11 for the invariants they carry.

Child bodies live in `prompts/child-<name>.md` with the shared tail in
`prompts/child-return-rules.md`, read through the ordinary prompt loader. Only the
non-prose part — name, routing description, `tools`/`excludeTools`, and the
step-to-child mapping — stays in `pi/child-agents.ts`. Bodies were first written as
TypeScript constants; that put prompt text outside the directory where every other
prompt lives, and was moved.

Still unmeasured, and not blocking: two pi-lens instances contending for one
workspace cache, the duty cycle of real children, and whether `--exclude-tools`
catches dynamic tool activation.

## 6. Images: the built-in setting is not reachable per session

`images.blockImages` (`docs/settings.md:117`) strips ImageContent from `user`
**and `toolResult`** messages, which is exactly how a screenshot enters context.
It would have prevented the measured 8.4-minute degradation and the
`Download multimodal file timed out` error. But:

- There is **no CLI flag and no env var** for it. The setter is called only from
  the TUI settings selector (`interactive-mode.js:4354`).
- The extension API exposes `getSettings(): Settings` — a **copy, read-only**
  (`extensions/types.d.ts:1343`). There is no `setSettings`, no `setBlockImages`,
  no `settingsManager` on the API. An extension cannot enable it for its session.
- Project `.pi/settings.json` would apply to children too, since they share the
  working folder as cwd — blinding the viewer along with the parent.
- It also removes the capability: the agent sees "Image reading is disabled."
  instead of the evidence it was checking.

Two per-session levers exist, and the shipped one is **`tool_result`**, not
`before_provider_request`. The wire hook may replace the outgoing payload
("Returning any other value replaces the payload for later handlers and for the
actual request", `docs/extensions.md:864-866`), but replacing it there leaves the
image **in the session history**: every later turn re-serializes it and the hook
has to strip it again, forever. Substituting the tool result instead means the
image never enters history at all, so the prefix is stable from the first turn and
there is nothing to strip a second time. `event.input` carries the real file path,
which is what the notice names.

Children do not load the engine's extension (it is passed explicitly with
`--extension`, like the read-only guard), so the viewer still sees images.

**Residual gap, stated rather than papered over:** `tool_result` covers images
that arrive as tool results, which is how an engine step reads a screenshot. An
image arriving inside a `user` message would not be stripped. The engine sends
text prompts and passes attachments as paths, so that route is not reachable in a
pipeline run; a future caller that pastes image content into a prompt would need
the wire hook as well.

**Correction to an earlier conclusion in this work:** the bespoke image hook was
called a reinvention of a built-in. It is not — the built-in is unreachable per
session. The separate design of "evict the image once at a stable boundary" *is*
superseded: nothing needs evicting.
