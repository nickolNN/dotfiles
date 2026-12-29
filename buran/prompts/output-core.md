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
- `changeClass` (resolve only): what the change actually touched — `none` (no
  edit was needed; the empty diff is the outcome), `docs` (documentation or
  prose only), or `code` (source, configuration or dependencies changed). The
  engine skips review/test/pr by it (`none` skips all three, `docs` skips
  test); resolve is ground truth and overrides refine's expectation upward
  only.
