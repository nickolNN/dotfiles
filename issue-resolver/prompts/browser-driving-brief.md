## Driving a page

Two regimes, by the address you point the browser at — the boundary lives in
*Internet & browser tools* in the global instructions and is not repeated here.
A local target is the app under development: drive it for throughput. Anything
else is the internet, where the pacing and tool-precedence rules there apply.

Reuse before you author: the repository's covering spec and helper layer, then a
probe an earlier round left.

Drive the real app with `agent-browser`'s own commands — `find role/text/label`,
`click`, `fill`, `get text/attr/value`, `wait`, `snapshot`, `screenshot`. It is
already installed (`agent-browser` on `PATH`) and ships its own guide and command
table: start with `agent-browser skills get core` instead of guessing flags.

- One scenario is ONE `bash` call, never one command per turn: `agent-browser
  batch` reads a JSON array of commands on stdin.
- Export `AGENT_BROWSER_DEFAULT_TIMEOUT=10000`. An element still absent after
  10 s is recorded as "not found after 10 s" and moved past — two attempts on one
  selector is a defect report, not a retry loop.
- Known controls need no prior snapshot, and `wait --text`/`--fn` asserts the
  outcome inside the same batch. Unknown page: `snapshot -i -c` ONCE, then one
  batch against those refs. Refs die after a navigation.

`agent-browser eval` is a last resort for ONE assertion the semantic commands
cannot express. Your own script is legal for a gap you NAME — run it as ONE
process. What is not how this page is driven: a loop of raw-JS actions, one per
turn. A probe you wrote gets ONE fix attempt; then record the scenario as
unverified with the reason.

When a launch fails with `Executable doesn't exist at /opt/ms-playwright/…`, run
`bash pw-browsers.sh <repo-dir>` from the working folder. Never add a browser
dependency to the repository: its manifest is part of the change. Say in
`summary` which Playwright you used, and report a launch that fails both ways as
an unverified scenario with the exact error.
