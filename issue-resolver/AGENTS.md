# issue-resolver — agent notes

## Comments

Code here carries **no comments**; the doctrine and the directive-comment list
live in [`CODING_STANDARDS.md`](CODING_STANDARDS.md) §Knowledge. Invariants a
future reader could break without noticing live in
[`docs/DESIGN-NOTES.md`](docs/DESIGN-NOTES.md) — read it before touching
pipelines, pi sessions, the report path, SSE or the DB.

## Repository layout

`backend/` Fastify API + pipeline engine (`src/workflow`), `frontend/` React UI,
`shared/` the contract both sides compile against, `prompts/` step prompts,
`bin/` operational scripts, `docs/` design notes.

Which document answers which question:

- `README.md` — Russian, for the human running it: how to start it, env vars, the
  API table.
- `docs/FEATURES.md` — what the system does, in the present tense.
- `docs/DESIGN-NOTES.md` — why, and the invariants the code cannot express.
- `docs/SUBAGENT-REVISION.md` — the subagent topology: what delegation replaces,
  what stages are still for, and the measured child toolsets.
- `CODING_STANDARDS.md` — the code doctrine; `docs/REVIEW-EXCEPTIONS.md` — the
  decisions a review must not reopen.

## Working rules

- [`CODING_STANDARDS.md`](CODING_STANDARDS.md) is the code doctrine — read it
  before adding a status, a kind or a mode, and before reporting a file-size
  finding: [`docs/REVIEW-EXCEPTIONS.md`](docs/REVIEW-EXCEPTIONS.md) lists the
  files that are at the ceiling on purpose.
- `shared/` is a contract: change it only with the backend and frontend in the
  same commit.
- Tests are the specification of behaviour: a change lands with a test that
  fails without it.
- Verification before reporting done: `npx tsc --noEmit` in `shared/`,
  `backend/`, `frontend/`, then `npx vitest run` in each.
- A suite run is evidence only for the tree it started on. Write `HEAD`, the
  wall-clock start and `free -m` into the log as the first line, and check that
  no source file has an mtime past that stamp before you believe the result.
- Acceptance of a commit runs against the commit, not the working directory:
  `git checkout-index -a -f --prefix=/tmp/verify/`, then `node_modules` built
  from symlinks with `@issue-resolver/*` pointed inside the copy. A dirty tree
  carries other waves' edits, so its green log proves nothing about what lands.
- Model ids travel as `provider/id` at every hop: the UI select value, the
  backend catalog check, the pi spawn. A bare id silently degrades to the
  provider default.
- A running iteration holds its launch-time `RunIterationInput` in memory:
  editing `iterations.step_models` / `step_thinking_levels` in the DB reaches
  only the next launch (abort+resume, repeat). Read the consumer before
  surgery applies here first.

## Language

The repo map lives in [`CODING_STANDARDS.md`](CODING_STANDARDS.md) §Language;
the law itself is global (`GLOBAL_AGENTS.md` §Language).