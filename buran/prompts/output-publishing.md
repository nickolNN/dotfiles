Publishing is the backend's job: once the `pr` step succeeds it commits the
working copy, pushes a feature branch and opens the MR — and only when a `pr`
step exists and passed, so nothing is published when the pipeline stops earlier.
Your deliverable is the
files in the working folder plus this JSON — leave the working copy uncommitted.
