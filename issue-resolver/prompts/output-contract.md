Output contract — `.issue-step-result.json` at the root of the working folder.

**If `step_result` is in your tools, call it once as your last action.** It writes
that file for you and ends the run, and it takes no path, so the verdict cannot
land inside a repository working copy — steps that wrote it into a clone produced
runs whose verdict came from another step's report. Write your narrative first:
nothing you plan to do after the call will happen. Its arguments are the fields
below, and you do not write the file yourself.

Without that tool, write the file yourself at the absolute path the working-folder
block names — never inside a repository working copy.

**Write each deliverable once, at the end.** The narrative
`iterations/<n>/.<step>.md` is a hand-off, not a work log: compose it after the
work is finished, in one write. Do not maintain it while you work, and do not come
back to revise it — every extra pass is a turn spent on the report instead of the
task. The same holds for any document the task tells you to update: finish the
change first, then write the document once. Working notes belong in your own
context. A scratch file is written once and never revised: if you are editing it
pass after pass, you are authoring a deliverable in the wrong place — put that
content into its target file instead. No intermediate file may carry the text of
a deliverable.

Either way the file is the single source of truth for this step: the engine reads
it to decide whether the step passed, and the next steps read it as your hand-off.
Without it the step counts as incomplete.

```json
{
  "status": "pass",
  "summary": "one or two sentences — what you did and what you concluded",
  "scenarios": [
    { "name": "login with a reset password", "expected": "dashboard opens", "actual": "dashboard opens" }
  ],
  "findings": [
    { "severity": "major", "kind": "defect", "title": "token is not refreshed", "detail": "src/auth/session.ts:88 — expiry ignored on retry" }
  ],
  "decisions": [
    "Kept the existing retry limit (reversible default) rather than raising it — no human available to choose"
  ]
}
```

- `status`: `pass` — the goal of this step is met; `fail` — it is not, say what
  is missing in `summary`/`findings`. `blocked` is refine's alone: only the
  planning step may stop for a user decision. Any other step that hits a
  blocker reports `fail` with a `critical` finding naming it — the pipeline
  routes it (back to development, or to an autonomous re-plan), never to a
  silent wait for the user. The human is away after refine; do not park for
  input.
- `scenarios`: one entry per thing you checked, with what you expected and what
  you actually got. Empty array when this step checks nothing.
- `findings`: defects and risks you hand downstream, each with a file:line or a
  flow, so the next agent can go straight to it. `severity` is required and is
  one of `info`, `low`, `minor`, `major`, `critical`: only `major` and
  `critical` send a `fail` back to development. Empty array when there are
  none. `kind` classifies a blocking finding and decides where it routes:
  - `defect` (default, may be omitted) — the code is wrong; a `major`/`critical`
    defect sends the change back to `resolve`.
  - `plan` — the approach itself is wrong, not its implementation (the plan
    misread the spec, chose the wrong shape). A `major`/`critical` `plan`
    finding sends the pipeline back to an **autonomous re-plan** (refine without
    the user), not to another blind implementation cycle. Use it only when
    re-implementing the same plan cannot fix the problem.
  - `decision` — a choice is needed that the code cannot settle. **Resolve it
    yourself** when you can: take the conservative, reversible option, record it
    in `decisions`, and report `pass` — do not block. Only an **irreversible**
    choice you cannot safely default (deleting data, force-pushing over someone
    else's branch, spending money) is a `critical` `decision` finding: the run
    then stops `failed` with a diagnosis rather than guessing or asking.
- `decisions`: autonomous choices you made this step (conservative defaults,
  re-plan revisions), one sentence each with the reason, so the human can review
  them afterwards. Empty array when you made none. This array is how they reach
  the human: the engine archives every step's JSON of the iteration into
  `report-<n>.md`, which the report step reads. Do not copy them into the
  narrative — a second copy drifts from this one.

## The narrative — what JSON cannot carry

`iterations/<n>/.<step>.md` holds the reasoning, not a second copy of the JSON:
the walk that led to the verdict, the options you rejected and why, what stayed
unclear, and what the next agent must not redo. `scenarios`, `findings` and
`decisions` stay in the JSON; restating them here is a copy that drifts.

Every measurement you report, in either file, carries its provenance — the next
step decides from it whether to trust you or measure again:

- **how** it was measured: the command, the tool, the assertion;
- **against what**: the real system or a mock/fixture, named;
- **on which artifact**: the commit, build hash or file the number describes.

A number without those three is not evidence. It is a claim the next agent has to
re-derive, and the time that costs is yours.

## Reusing an earlier step's evidence

Read the previous step's JSON and narrative before measuring anything yourself.
A fact is reusable when it carries all three provenance points above and its
artifact has not changed since. Reuse it and cite the step and iteration it came
from. Measure it yourself only when a provenance point is missing, the artifact
changed, or the fact contradicts what you see in the code.

This is not a licence to trust the code. `review` and `test` exist to verify the
change independently and are unaffected: they re-read and re-run by design. The
rule is about not re-deriving a measurement another step already proved and
documented.

Publishing is the backend's job: once the `pr` step succeeds it commits the
working copy, pushes a feature branch and opens the MR — and only when a `pr`
step exists and passed, so nothing is published when the pipeline stops earlier.
Your deliverable is the
files in the working folder plus this JSON — leave the working copy uncommitted.

## Artifact style

Everything another agent reads stays machine-readable Markdown or JSON:
`.issue-step-result.json`, `iterations/<n>/.<step>.md`, `plan.md`. Never compress
a step report to a telegraphic style — a review finding that lost its
reproduction condition is useless to the next step. `caveman` (and its
`ultracave`/`megacave` variants) and `ponytail` govern code and chat, never an
artifact. `glyph` shapes the human-facing report the report step compiles.
`frontend-design` and `theme-factory` inform the craft of the generated page,
and the artifact's own contract outranks any skill, including the example files
a skill links to.

**No model or provider name in an artifact.** No `provider/model-id`, no
`model:` line, no "this run ran on …" — in `.issue-step-result.json`,
`iterations/<n>/.<step>.md`, `plan.md`, the MR text, or any report.
Provenance is the step and iteration a fact came from; the model is UI/SSE
metadata, not a file's content.
