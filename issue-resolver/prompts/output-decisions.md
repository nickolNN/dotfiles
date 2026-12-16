- `decisions`: autonomous choices you made this step — the consequential and
  irreversible ones (approach changes, defaults a human must ratify, re-plan
  revisions), one sentence each with the reason, so the human can review
  them afterwards. Empty array when you made none. This array is how they reach
  the human: the engine archives every step's JSON of the iteration into
  `report-<n>.md`, which the report step reads. Do not copy them into the
  narrative — a second copy drifts from this one.
