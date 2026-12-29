## Artifact style

Everything another agent reads stays machine-readable Markdown or JSON:
`.issue-step-result.json`, `iterations/<n>/.<step>.md`, `plan.md`. Brevity
applies to artifacts too — the `artifact-style` skill governs what to cut and
what evidence to keep. Terse structured fields are welcome; padding is not.

The human-facing report is brief, clear and to the point, in Russian — verdict
first, evidence as `file:line`. The `artifact-style` skill owns the artifact
contract: the `glyph` core, rendering from `file://` with no external
resources, one carrier per shape, the screenshot gallery.
`frontend-design` and `theme-factory` inform the craft of the generated page;
the artifact contract outranks them and any example file a skill links to.

**No model or provider name in an artifact.** No `provider/model-id`, no
`model:` line, no "this run ran on …" — in `.issue-step-result.json`,
`iterations/<n>/.<step>.md`, `plan.md`, the MR text, or any report.
Provenance is the step and iteration a fact came from; the model is UI/SSE
metadata, not a file's content.
