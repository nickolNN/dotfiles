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
