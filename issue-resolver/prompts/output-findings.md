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
