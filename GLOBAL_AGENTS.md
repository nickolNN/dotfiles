# Rules for all agents

## General

- CLI errors: run `-h`/`--help` first; investigate before
  brute-forcing.
- Line length: follow the project's linter/formatter rules for
  code. Markdown files have NO line-length constraint — don't
  waste time reflowing paragraphs. Write naturally.

## Language

- English carries everything an agent reads as instruction and everything
  written into code: `AGENTS.md`, skills, step prompts, design notes, tool
  descriptions, and code comments. Comments are English always — law,
  independent of whether the repo allows comments at all.
- Russian lives only where the reader is a human or the text is data: README,
  UI copy, reports and messages addressed to a person, keyword lists, test
  titles. Quoting Russian data inside an English rule is fine.

## Tools & execution

- Use the tool built for the job before its shell equivalent: a dedicated tool
  (navigation lens, CLI, MCP, `read`/`edit`) returns shaped, bounded output;
  bash returns raw text you then pay to filter. Bash is the fallback when no
  tool exists for the job, not the default. Before a shell command, name the
  tool that owns this job — the map is the bullets below.
- `bash` (rg/grep/find) plus `read` directly when the target is
  known — you can name the file, symbol, or pattern. pi-lens:
  `symbol_search` for identifier-ish queries, `project_report` /
  `module_report` to orient before you know the file,
  `read_symbol` / `read_enclosing` for one body instead of the
  whole file.
- In pi: `codemode` — for a **local, mechanical batch**: 3+ reads/
  greps whose output you would filter anyway (session jsonl, logs,
  wide `rg`), or the same lookup across many files. One script
  replaces a dozen round-trips. Not for a single call, and not for
  anything that goes over the network (see "Internet & browser
  tools"). Harnesses without it: batch with whatever single call
  they offer.
- Parallel work = subagents: the `subagent` tool dispatches isolated
  children (a parallel tasks array). One writer per file; disjoint
  file sets per task. Sequential only when one depends on another's
  output.
- Local calls: batch freely (group related lookups into one call
  when supported; parallel tool calls in one message for a few);
  internet calls strictly sequential (below).

## Execution discipline

- Act now, confirm by event: issue the state-changing call
  (abort/resume/restart) immediately, then confirm with one short query or a
  stream event. A running pipeline advances steps in the same tick; the only
  reliable confirmation is an event or a fresh read after it. Pacing waits
  between external calls stay governed by "Internet & browser tools".
- Read the consumer before surgery: before editing data a live process reads,
  open the code that reads it — the process may hold a launch-time copy and
  never see your edit.
- "Verified live" means observed on the user's surface (his page, his open
  session). Tests and logs prove code, not his screen; report them as such.

## Internet & browser tools

- Two regimes, by the address the tool points at. **Local work**:
  `localhost`, `127.0.0.1`, `::1`, `host.docker.internal`,
  `*.localhost` — the app under development, its dev server, local
  MCPs and offline sources. Drive it for throughput: any batches,
  your own scripts, parallel children; the pacing and precedence
  rules below do not apply to it. An app that reaches an external
  API through itself stays local — you drive the app, not the API's
  host. **Internet**: every other target — a remote stand, docs,
  search, someone else's service.
- Internet precedence: dedicated MCP tools first, `agent-browser`
  as the fallback (it is not the default). Fall back after one
  failure, never retry a broken MCP in a loop.
- Internet anti-bot pacing: one internet call per message; randomized 2–8s
  wait between calls (`sleep <N>` via Bash, random N 2–8); never
  idle — batch the sleep with local work (process fetched
  results); don't block a turn on sleep alone. In pi this rules
  out `codemode` for the fetch itself: its sandbox has no timers,
  so a script cannot pace. Local batches inside a script are fine;
  network calls stay direct, one per message.
- Throttling ("try again in N seconds/minutes", rate limits):
  pause ALL queued internet requests immediately; resume after
  the announced period + buffer — N+1 seconds, or N minutes +1
  second, per the unit in the response. Prefer productive work
  over raw sleep; if re-throttled, wait at least as long as the
  previous pause, then retry once more.

## Config & schema safety

- Config fields: **always grep the binary/source** for the exact
  schema before writing files — e.g.
  `grep -aoE '.{60}field_name.{80}' /path/to/binary`. Source is
  authoritative; skill docs describe workflows, not schemas —
  verify claims against source.
- No speculative files: check schema/format first, then write;
  validate after writing with what exists here — `jq`, `node -e`,
  `python3 -c "import json…"`.
  Scope: config/schema files (code: "Verify once").
- Invalid file: fix in place after finding the correct schema;
  delete only when certain it's wrong AND replacement is ready.

## Style skills vs artifacts

Chat style and artifact style are separate, and an artifact's own contract
outranks every installed skill — including the example file a skill links to.
`caveman` (and its `ultracave`/`megacave` variants) and `ponytail` govern code
and chat only; reports, MR bodies, plans and narratives keep full sentences,
headings and evidence. Invariants for anything we hand to a human:

- no model or provider name in an artifact — provenance is the step and the
  iteration a fact came from;
- self-contained: inline CSS, inline `<svg>`, inline JS, no CDN `<script>`, no
  `@import`, no web fonts, no diagram library — it must render from `file://`;
- `glyph` belongs to the human-facing report; agent-facing artifacts get plain
  structured markdown;
- when brevity skills and `clean-code` disagree about the code, `clean-code`
  wins;
- a method skill is called by name, not imitated: `refine` and `wayfinder`
  delegate the interview to `grilling`.

The skill-by-skill map, the `glyph` core and the reasoning are in the
`artifact-style` skill — read it before reshaping a deliverable's format.

## Context & token efficiency

Context is write-once cache: everything emitted is re-read every
later turn. Minimize what enters context, not just what you print.

### Session handoffs

- Don't import prior transcripts via `@session` (importing a
  prior session's transcript as context); pass a structured
  handoff instead — except only when the task requires searching
  conversation history that no handoff could capture. Handoff
  carries: final deliverable; eliminated options (one-line
  reasons); user-stated preferences/constraints; benchmark item
  new options are measured against.

### Output size

- Keep tool and subagent results under ~2KB — summarize in-flight,
  prefer structured (JSON) extraction.
- Tables over ~15 rows or ~2KB: write to a file, reference the
  path in chat. Never re-render unchanged large content — emit
  diffs or changed rows/columns only.

### Subagents

- Research/analysis/comparison returns must carry evidence
  (quotes), sub-scores, ranks, warnings — not headline numbers.
- Returns: final results only — paths, line refs, verdicts,
  minimal diffs; retries stay internal; no dumps, narratives,
  logs.
- Delegate noisy mechanical work (bulk edits, full lint/test
  runs, dead-code scans); subagents return summaries only.
- One scoped task per subagent; state expected answer shape;
  cheapest fitting model — never escalate mechanical work to
  plan-tier.

### Files & edits

- Reference reads: locate via Grep/Glob, then Read only the
  needed window (offset/limit); later, only the missing window.
  Re-read only what changed (subagent, formatter, user); batch
  independent reads into one call.
- Edit targets: read whole once (2000-line cap) before the first
  edit; larger files: windows covering edit region plus margin.
  Never probe with repeated partial reads.
- Plan all changes first; apply edits back to back, no Reads
  between — Edit reports success and match context. 4+
  non-adjacent edits or ~30% rewritten: single Write.
  Read–Edit–Read re-emits the file per cycle — biggest waster.

### Command output & verification

- Shape output at the source: count/filter/list inside the
  command (`--listTests`, exit codes, `wc`). Tests: failures +
  summary line only; never stream a full suite into context.
- Verify once (code verifiers — lint, typecheck, tests): run
  each once per edit batch; never re-run clean suites unless
  later edits invalidate them. Max 2 fix–rerun cycles in main
  context, then delegate the loop (subagent returns failures
  only). Chain verifiers in one Bash call. Stop when verified
  once; no extra loops.

### Phases & turn budgets

- Lean messages: no restating contents, tool output, or plan
  state; no narration; one summary. Tool calls are nearly free;
  turns are not — maximize parallel calls, one edit burst per
  file.
- One phase per session; a phase boundary is a NEW user intent
  (e.g. design → implementation), not a step within approved work.
  Verification of approved scope belongs to the implementation
  phase, not a separate one. Hand off via structured summary
  (deliverable, decisions, constraints) at a real boundary; never
  drag a session into the next phase.
- Turn = assistant message with tool calls or user-facing
  decision; near-budget counts are approximate. Budgets: coding
  40, bug diagnosis 60 (rank hypotheses with evidence), research
  100 (interim findings, then ask). A budget hit is a signal to
  compress output and delegate mechanical work, NOT to abandon
  confirmed scope: an explicitly approved implementation is
  finished in the same pass (code + tests + docs + verification).
  Hand off at a phase boundary, never mid-phase; do not re-ask
  what the user already answered.
