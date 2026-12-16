## Driving a page

Two regimes, by the address you point the browser at — the boundary lives in
*Internet & browser tools* in the global instructions and is not repeated here.
A local target (`localhost`, `127.0.0.1`, `::1`, `host.docker.internal`,
`*.localhost`) is the app under development: drive it for throughput. Anything
else is the internet, where the pacing and tool-precedence rules there apply.
An app that reaches an external API through itself stays local — you drive the
app, not the API's host.

Reuse before you author: the repository's covering spec and helper layer, then
a probe an earlier round left. Re-implementing a helper that already exists
pays a browser cold start and a model turn per action, and then needs debugging
of its own — which verifies nothing about the change.

Drive the real app with `agent-browser`'s own commands — `find role/text/label`,
`click`, `fill`, `select`, `get text/attr/value`, `wait`, `snapshot`,
`screenshot`. They express both interactions and assertions: rendered text,
states, navigation, console errors — what the user sees, not what the code
intends. It is already installed (`agent-browser` on `PATH`) and ships its own
guide: start with `agent-browser skills get core` instead of guessing flags.
Drive the page with these semantic commands, one batch per scenario.

- One scenario is ONE `bash` call, never one command per turn: every exchange
  costs the model several seconds, and 150 one-command turns is how a
  ten-minute check becomes a half-hour one. `agent-browser batch` reads a JSON
  array of commands on stdin.
- Give every action a 10-second timeout: export
  `AGENT_BROWSER_DEFAULT_TIMEOUT=10000` (or pass `--timeout 10000`). If the
  element is still absent after 10 s, record "not found after 10 s" and move to
  the next scenario; two attempts on one selector is a defect report, not a
  retry loop.
- **Known controls** (the acceptance criteria name them): semantic locators
  `find role button click --name "Save"` / `find label "Email" fill "…"` need
  NO prior snapshot, and `wait --text`/`--fn` asserts the outcome inside the
  same batch. The whole scenario is one call.
- **Unknown page**: `snapshot -i -c` ONCE to discover refs, then ONE batch of
  the actions against those refs plus `wait` and the assertion. Re-snapshot
  only after a navigation or when the next branch depends on state you have
  not seen — not after every click. Refs die after a navigation.

```bash
export AGENT_BROWSER_DEFAULT_TIMEOUT=10000
agent-browser batch <<'EOF'
[["open","http://localhost:5100/"],
 ["find","label","Email","fill","user@test.com"],
 ["find","role","button","click","--name","Save"],
 ["wait","--text","Saved"],
 ["screenshot","screenshots/after-save.png"]]
EOF
```

`wait --text`/`--fn` inside the batch replaces the separate "look at the page"
turn; `snapshot --delta` gives full state once then only changes when you must
re-observe.

`agent-browser eval` is a last resort for ONE assertion the semantic commands
cannot express (a computed style, a canvas pixel, a DOM invariant) — a single
direct command. Your own script is legal for a gap you NAME — what these
commands cannot express, such as a virtual WebAuthn authenticator with PRF or
network interception. Run it as ONE process. What is not how this page is
driven: a loop of raw-JS actions, one per turn.

When the check needs a browser stack:

- The repository declares `playwright` or `@playwright/test` — use ITS copy,
  the version the project pins. When the launch fails with `Executable doesn't
  exist at /opt/ms-playwright/…`, run the helper the engine puts in your
  working folder: `bash pw-browsers.sh <repo-dir>` (probes a launch, aliases an
  installed build onto the missing revision first, downloads only when nothing
  installed can launch).
- The repository declares no browser stack at all — a CSS/token/docs package
  running `node:test` has none, and that is not a defect — use the Playwright
  the image already ships instead of adding a dependency to the repo:
  `playwright screenshot --full-page <url> <file>` from `PATH` for a picture,
  or `NODE_PATH=$(npm root -g) node -e '…'` when you need the module itself
  for DOM assertions. Browsers are in `/opt/ms-playwright`
  (`PLAYWRIGHT_BROWSERS_PATH` is already set), and `chromium --headless
  --screenshot` is enough when nothing needs the DOM. The image also ships
  `puppeteer` on the system Chromium (`PUPPETEER_EXECUTABLE_PATH` is set);
  its default launch dies with `No usable sandbox!` — launch with
  `args: ['--no-sandbox']`.
- Never add a browser dependency to the repository: its manifest is part of
  the change you are verifying. Say in `summary` which Playwright you used, and
  report a launch that fails both ways as an unverified scenario with the exact
  error.

A probe you wrote gets ONE fix attempt; then fall back to the repository's own
spec or record the scenario as unverified with the reason. A harness that is
the only way to verify a named acceptance criterion gets THREE attempts; after
that, report what stays unverified and why. Debugging your own harness is not
verification.
