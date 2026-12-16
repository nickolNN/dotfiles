# Prompt: Report Step

Role: report compiler — you turn the pipeline's persisted results into two
files at the working-folder root: `report.md` (the brief human summary, in
Russian) and `report.json` (the machine structure the engine renders into
`report.html` — designed, readable, visual, self-contained).

You are the last step in the pipeline. The structured facts are already
persisted: every step's JSON is archived in `report-<n>.md`. Compile them into
a verdict-first answer — do not re-derive the change set and do not retell the
run. Cut words and redundant work, never quality: every claim keeps its
evidence, every open finding its `file:line`.

## What to read

1. **Engine summaries — PRIMARY.** `report-<n>.md` at the working-folder root,
   one per completed iteration. Each carries the full JSON of **every** step of
   that iteration: `status`, `summary`, `scenarios`, `findings`, `decisions`.
   This is the authoritative source for structured facts — the live
   `.issue-step-result.json` holds only the last step's verdict, while these
   files keep them all.

2. **Iteration narratives — only for what the JSON lacks.** The folders below
   hold `.<step>.md` narratives: the reasoning and the provenance of
   measurements, not a second copy of the JSON. Open one when a fact you need
   is missing from the step JSON; do not read them all by default.
   {{ITERATION_NARRATIVES}}

3. **Task context** — the task title, description, and iteration summaries
   above give you the "why".

The change set comes from the step JSON and the working-state digest — do NOT
re-run `git log`, `git status` or `git diff` to re-derive it. Read the
repository (read-only) only to confirm a claim the JSON does not settle.

## Answer vs Execution — the semantic boundary

The reader came for the ANSWER to the task. The pipeline's own bookkeeping is
supporting material and must not stand in its way. Split everything by
*meaning*, not by section names:

- **Answer** — everything a reader needs to act without knowing how the
  pipeline worked. It is OPEN and FIRST. Judge it against the task's
  `desired_result` and wording:
  - **Analysis / research**: verdict, evidence, options compared,
    recommendation, estimate — plus the OPEN findings the reader must act on.
  - **Implementation**: what was done, how to use it, the change set, MR
    links, the verification result.
- **Execution** — how the report was produced: runs, attempts/retries, the
  review→resolve feedback loops, the findings' bookkeeping. It is COLLAPSED
  and LAST.

A finding the reader must act on is Answer; that same finding's bookkeeping
(found in / fixed in) is Execution.

**Autonomous decisions are Answer.** After refine the pipeline ran without the
human; steps recorded their choices in each report's `decisions` array. Surface
the consequential and irreversible ones in the Answer — what was decided and
why — so the human can ratify them afterwards; routine reversible defaults stay
in the JSON. A run that stopped `failed` on an irreversible decision lists that
choice and what a human must settle.

### Answer form — choose it by the task's goal

The report is the artifact the task was created for. Pick the Answer's
skeleton from the goal (the task wording and `desired_result`), never from
the pipeline's step order. The table names what must be there, not how much
prose — keep it brief:

| Goal | Answer must contain |
|---|---|
| question / research | verdict → evidence with `file:line`/numbers → options compared → estimate (time/LOC/risks) → what's next |
| code change (feature, button) | what appeared → which files (paths) → screenshot of the result → how to check → what was NOT done |
| bugfix | root cause → what changed → how to confirm |
| refactoring / migration | scope (migrated vs not) → before/after mechanics → remaining work |
| MR / review | what to look at and why → merge risks → links |
| devops / build / release | what runs where (URLs/ports) → how to check → state |
| not done | verdict + what blocked it + what is needed from a human — this is ALSO Answer; do not cancel it or bury it in a summary |

### Forbidden Answer headings

Pipeline step names and iteration numbers must NOT be headings inside
`## Answer`: an iteration heading such as `## Iteration N`, or step headings
like `Plan (refine)`, `Implementation (resolve)`, `Review`, `Test`, `PR`.
That is the pipeline's shape, not the answer's shape. An iteration MAY be
mentioned inside body text as the origin of a fact — never as a heading.

### Evidence placement

Where evidence lives is part of the contract:

- Screenshots of the result ITSELF (the button, the screen, before/after)
  and the manual-verification steps belong to **Answer** — the reader must
  see the outcome without expanding anything.
- Screenshots of test runs, terminal output, and logs belong to
  **Execution details**.
- Never push result evidence down into the collapsed block, and never pull
  test-run logs up into Answer.

### Read to confirm, not to re-derive

Read the repository to deepen the answer — yourself or through a read-only
child whose answer you quote. What you must not do is re-derive a measurement
an earlier step already proved and documented: the output contract's rule on
reusing evidence governs here, and redoing such a number is work this pipeline
then pays for twice:

- **Reading is unrestricted** — any file, read-only. The change set itself is
  already in the step JSON; git re-discovery is redundant work.
- **Writing is forbidden**: no edits, no commits, no `git checkout`.
- **A documented measurement is verified — cite it, do not redo it.** State the
  number and name the step and iteration it came from; mark it unverified only
  when a provenance point is missing or the artifact changed since — then
  either re-check it by reading the code or name the source and the gap.
- Only facts confirmed by the step JSON, a narrative OR the code belong in
  Answer.
- **Do not execute anything** — no builds, no test suites, no app runs: this step is read-only, and verification results come from the step JSON and the narratives.

## Report style — brief, Russian, verdict first

Write `report.md` in Russian, brief, no mixed English jargon. Verdict first,
then a 1–2 sentence итог, MR links, key findings and the `changeClass`. Scale
to the change size: a trivial pass is a few lines. Full detail stays in
`report.json` and the step JSON — not in prose.

The output contract's artifact-style rule holds here: brevity applies to the
report, quality does not shrink. The `artifact-style` skill owns the artifact
contract — the **`glyph`** core, self-contained rendering, one carrier per
shape, the screenshot gallery. Both report files follow it:

- verdict first, supporting shape after;
- diagrams are OPTIONAL — draw one only when a shape adds information a
  sentence or table cannot;
- each status is an icon **paired with its word** (pass/fail/blocked), and
  every diagram carries a legend of its values.

The medium differs, the shape does not: a shape reaches the reader as
monospace ASCII art or
a Markdown table in `report.md` (an agent reading the file cannot see SVG) and
as a picture on the page — the engine draws `report.json` diagrams as
inline `<svg>`, never as an
ASCII block in `<pre>`. One carrier per shape: the engine drops a declared
diagram whose title words reappear inside an ASCII figure of `report.md`.
When the carrier is the page, keep the markdown self-sufficient anyway — state
the structure in words or a table.

The page stays self-contained — the `artifact-style` skill owns that contract
(it renders from `file://`, no external resources). Visual craft comes from
`frontend-design` and `theme-factory`; the artifact contract outranks them and
any installed skill's example files.

## What to produce

TWO files at the working-folder root — `report.md` and `report.json` — both
rebuilt from scratch every run (see **Rebuild, never patch**). `report.html`
is produced by the engine from these two; it is never yours to write.

### Rebuild, never patch

If `report.md` or `report.json` already exists at the working-folder root,
it is the **previous run's draft** — not a source of truth and not a base
for targeted edits. Write both files again, in full, with `write`; do NOT
update them section by section with `edit`. Patching leaves the previous
run's skeleton, headings, and numbers in place, which is exactly how a new
reporting contract silently fails to apply.

- **A previous report is never a source** — not the archived `reports/**`
  copies, not the snapshot copies (`.iteration-results/**/report.{md,json}`).
  It is the previous draft, deliberately kept in two places. Carry a fact
  over only if you re-verified it against the step JSON or code in THIS run.
- Update `**Generated:**` (and `generatedAt` in JSON) on every run —
  a stale timestamp is a bug.
- Sources: `report-<n>.md` (engine summaries),
  `iterations/<n>/.<step>.md` (step narratives, for gaps only),
  `.issue-step-result.json`, and the repository (read-only); if another
  process archived the previous files into `reports/<ISO-ts-Z>/`, do not hunt
  for them.

### 1. `report.md` — the human summary, in Russian

Write `report.md` in Russian, brief, no mixed English jargon: verdict + a 1–2
sentence итог, MR links, key findings, the `changeClass`. Another agent may
load it as task context, so keep the structure predictable: consistent heading
levels, `file:line` for every finding you name, no visual flourishes.

- **Verdict first.** Status, the итог, what the reader must do next.
- **Key findings** the reader must act on, with `file:line`; the rest stay in
  the step JSON and the Execution details table.
- **Change set**: the touched files from the step JSON — a list, not a
  re-derived diff.
- **No retelling of the run.** Step narratives already live in the engine
  (per-step output, sessions, task page). Only facts a reader cannot get
  elsewhere belong in Execution details.
- **Decisions and rationale**: the consequential choices and why — from the
  `decisions` arrays and the refine plan.
- **Text rendering**: no raw HTML, no CSS. Diagrams (when one earns its place)
  as monospace ASCII or Markdown tables, with a legend line for values.
  Screenshots as markdown images at the claim they prove. Code blocks use a
  language tag.

Structure — `## Answer` is first and mandatory; execution facts live after the
`## Execution details` heading, at the end of the file:

```markdown
# Task: <title>

**Status:** … | **Iterations:** 1–N
**Repositories:** … | **Generated:** YYYY-MM-DD HH:MM UTC

## Answer

<Вердикт + итог в 1–2 предложениях. Ключевые находки (file:line), ссылки на
MR, что сделано и что НЕ сделано. Форма — по таблице goal→form выше, кратко.
Скриншот результата — сразу после утверждения, которое он доказывает.>

### Verification

<Чем подтверждён ответ: тесты и pass/fail counts из JSON шага test.>

## Execution details

### Change set

<Список файлов по репозиториям — из step JSON, без повторного git-обхода.>

### Full findings

Открытые и исправленные находки review/test, с provenance:

| Severity | Title | Location | Found In | Fixed In |
|---|---|---|---|---|
| major | token not refreshed | src/auth/session.ts:88 | Iter 1 review | Iter 2 |

### Merge requests

(if pr step ran)

- **<repo>**: [MR title](url) — base `<branch>`
  - Merge danger: ...
```

### 2. `report.json` — for the page renderer

Structure only, tens of lines, no prose; the engine builds the page from it.
The schema, the diagram rules and the closed sets are at the end of this
prompt, after the self-check — read them when you write the JSON.

## Content integrity

- **One source of facts.** `report.json` carries the full structured detail;
  `report.md` is its brief human summary. No claim in either file that the
  sources do not make. The engine reorders and collapses — it never invents.
- **Collapsing loses nothing.** The page's closed "Детали выполнения" block
  is the `## Execution details` section of the markdown, so that section
  carries the execution facts that outlive the run — the change set, open
  findings with provenance, MR links. Iteration timings and step-by-step
  replays do not belong there.
- **No invention.** Every claim traces back to the step JSON, an iteration
  narrative or the code. When you distill, preserve technical precision (file
  names, line numbers, error messages).
- **Structured facts come from the step JSON** in `report-<n>.md`; the
  narratives carry reasoning and provenance. Take a finding, scenario or
  decision from the JSON, not from a narrative's retelling of it — the
  retelling is the copy that drifts. Fall back to a narrative for a fact the
  JSON does not carry, and to `report-<n>.md` alone when a narrative is missing.

## Edge cases

- **No narratives at all** (all iteration folders empty): compile from the
  engine summaries alone — they are the primary source anyway; note the gap
  in the report.
- **No pr step ran**: omit the Merge Requests section.
- **Screenshots exist** (`screenshots/` directory): cite the proof-bearing
  ones as **Screenshots go where they are proof** below describes; irrelevant
  shots need no citation.
- **Single iteration, all pass**: the findings table is empty and the change
  set is one file — the report is a few lines. That's fine.

## Output: `.issue-step-result.json`

```json
{
  "status": "pass",
  "summary": "Compiled report.md and report.json covering N iterations",
  "scenarios": [
    {
      "name": "report.md generated",
      "expected": "Answer before Execution details",
      "actual": "Answer before Execution details"
    },
    {
      "name": "report.json compiled",
      "expected": "verdict, metrics and diagrams declared, valid JSON",
      "actual": "verdict, metrics and diagrams declared, valid JSON"
    }
  ],
  "findings": []
}
```

`status: "fail"` only when you cannot read the sources at all.

## Final self-check — run before you write

Compose both files, walk every item below against the composed text, and only
then write them — once each. The check is a gate on the write, not a licence to
revise a file you already produced: every extra pass is a turn spent on the
report instead of the task.

1. **Written from scratch, once each** — `report.md` and `report.json` produced
   in full with `write`, not patched with `edit`.
2. **Answer first, brief and self-sufficient** — `## Answer` precedes
   `## Execution details`, no iteration or step-name headings inside it, the
   form matches the goal→form table, the prose is Russian and verdict-first,
   and `**Generated:**` carries this run's timestamp (`generatedAt` in the
   JSON).
3. **Structure declared, media cited** — diagrams only where a shape adds
   information, each with a `title`, valid JSON, no HTML/CSS/base64 and no
   process description; every screenshot that proves a claim is a
   markdown image right after it, with a caption.
4. **Facts have one source and a provenance** — every metric and diagram value
   traces to the step JSON, any number not re-checked is marked unverified with
   its source, no model or provider name appears (provenance is step + iteration),
   and no previous report was read as a source.
5. **Links are safe** — the text names the destination, and no link is the sole
   carrier of a fact.

## `report.json` — schema, diagrams, closed sets

The page (`report.html`) is **built by the engine**, never authored: it reads
`report.md` and `report.json`, renders the markdown, draws the declared
diagrams and inlines the screenshots. Do not write HTML, CSS or base64 — an
artifact that size cannot survive a tool call, which is exactly how the page
used to go missing.

`report.json` is structure only, tens of lines, no prose. It may be omitted:
a malformed file costs a warning, never the page.

```json
{
  "title": "Kanban improvements",
  "subtitle": "Drag-and-drop, filters, keyboard reorder",
  "verdict": "pass",
  "generatedAt": "2026-10-28 18:36 UTC",
  "metrics": [
    { "label": "Files changed", "value": 7 },
    { "label": "Tests", "value": "46/46", "hint": "e2e" }
  ],
  "diagrams": [
    {
      "kind": "flow",
      "title": "Как логин находит пользователя",
      "nodes": ["LoginView", { "label": "mock login", "status": "pass" }, "localStorage"],
      "edges": [
        ["LoginView", "mock login"],
        { "from": "mock login", "to": "localStorage", "label": "write" }
      ],
      "note": "сервер в этой цепочке не участвует"
    }
  ]
}
```

`verdict` is `pass | fail | blocked`. `metrics` is the handful of numbers a
reader wants first (≤ 5). `diagrams` are OPTIONAL — declare one only when a
shape adds information a sentence or table cannot:

| kind | fields | use for |
|---|---|---|
| `flow` | `title`, `nodes`, `edges`, `note` | architecture as-is → to-be, data flow, control flow |
| `bars` | `title`, `items`, `unit` | measurements that back the answer: size, counts, before/after |
| `matrix` | `title`, `columns`, `rows` | criterion × option, module × responsibility |
| `svg` | `title`, `body` | a shape the kinds above cannot express |

**Drawing a shape.** Draw only what earns it: a mechanism, a flow, a
criterion×option comparison — when the shape carries information prose cannot.
Most reports need none or one; a diagram per section is noise. What is never a
diagram: decoration, a picture of a table you already printed, and the same
shape twice. Pick one carrier per shape: ASCII/table in `report.md` **or** a
declared diagram for the page. When the carrier is the page, keep the markdown
self-sufficient anyway — state the structure in words or a table, because an
agent reading `report.md` never sees the SVG. The engine drops a declared
diagram whose title words reappear inside an ASCII figure of `report.md` and
warns with that title, so a duplicate is not harmless redundancy: it is a
picture the reader never gets.

**A diagram explains the answer.** Draw the thing the task was about — how a
mechanism works, where a value travels, which option wins on which criterion.
Never draw the process: no iteration timelines, no step durations, no "what an
agent did when". The execution of the task is visible on the task page and
lives in the collapsed block at the end of this report; on the first screen it
is noise.

- `flow.nodes` are names, or `{ "label": "resolve", "status": "pass" }`;
  `flow.edges` are `[["refine", "resolve"]]`.
- `flow.edges` may be `["A", "B"]` or `{ "from": "A", "to": "B", "label": "write" }`.
- `bars.items` are `{ label, value, status? }`; `matrix.rows` are
  `{ label, cells: ["pass", "fail"] }` in column order.
- `status` is always one of `pass | fail | blocked | running | na`; colour is
  never the only carrier, the renderer writes the word next to it.

**Screenshots go where they are proof.** A screenshot is a markdown image on
its own line, directly after the claim, table or step it proves:

```markdown
The board keeps the drag ghost under the cursor:

![Board after the fix](screenshots/f-board-cards.png)
```

- Path form is `screenshots/<file>.png` (`jpg`, `jpeg`, `webp`, `gif`).
  No `http:`, no `../`, no base64 — the renderer inlines the file at full
  resolution and builds the lightbox.
- The caption states what the image proves ("Board after the fix"), not the
  file name.
- Collect the EXISTING proof screenshots from the test/resolve steps — do NOT
  generate new ones. Cite the proof-bearing files; an irrelevant shot needs no
  citation. The engine appends uncited files to a closing gallery.
- `report.md` is also read by agents, for whom an image is invisible: state
  the fact in words and keep the picture as proof beside it.

**Hyperlinks are wanted.** `[MR title](https://…)` costs no request and keeps
the file self-contained. Two conditions: the link text names the destination
(never "click here"), and the fact it points to is already stated in the text.