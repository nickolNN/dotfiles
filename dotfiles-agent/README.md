# dotfiles-agent

A Docker dev environment that bakes a full coding-agent toolchain into a single
reusable `dotfiles-agent` image, then spawns **one container per project
folder**. All durable state lives in Docker volumes, so containers are
disposable and safe to recreate on the fly.

## What's in the image

- node 24 (bookworm), Go, neovim (official release)
- LSPs / formatters / linters (`eslint_d`, `stylelint`,
  `typescript-language-server`, `bash-language-server`, `gopls`,
  `golangci-lint`, `delve`, `lazygit`, …)
- browser automation: playwright + puppeteer + system Chromium
- `git-lfs`, for repositories that track large files
- `nginx` (`nginx-light`) to run a repo's local proxy config **natively** —
  micro-frontend repos ship `nginx-local/conf.d/*.conf` + `docker-compose.yaml`
  written for a laptop, and docker-in-docker is not available here, so the agent
  translates the compose volumes/hosts and serves them with `nginx -c`
- the `pi` coding agent + its packages (`pi-lens`, `pi-goal`,
  `pi-memory`, `pi-token-speed` — the
  tokens/sec status-bar meter) + skills (remote + repo `agent-skills/`).
  The packages come from the `BASE_PKGS` seed in the `Dockerfile`, which
  overrides the host's `pi/settings.json` list at finalize: a package added
  only on the host is missing here until the seed lists it too
- `tini` as PID 1 (`ENTRYPOINT ["/usr/bin/tini", "--"]`) so orphaned
  MCP / chrome / esbuild children are reaped instead of accumulating as
  zombie processes
- uid/gid aligned to the host user (`AGENT_UID`/`AGENT_GID` build args); the
  image's `node` user is renamed to `agent` while its group is not, so
  `id agent` prints whatever group already owns that gid (`node` at the default
  1000, `dialout` at the macOS gid 20). A `RUN chown agent:agent` therefore
  fails with "invalid group", and BuildKit accepts that string silently only in
  `COPY --chown`, where it drops the group. Renaming the group too is queued in
  the `Dockerfile` comment next to `groupmod`, deferred until a full rebuild is
  intended — the gid is what makes ownership work

See the `Dockerfile` for the full list and the reasoning behind each layer.

Downloads from GitHub releases (golangci-lint, lazygit, the pi-lens aux LSP
binaries) are pinned to explicit tags — never `releases/latest` — and
sha256-verified against the checksums the release published before anything
is kept. A failed fetch or a hash mismatch is a warning + skip, never a
build failure (best-effort). Bump the tag and its hashes together in the
`Dockerfile`.

## Scripts

| Script | Purpose |
| ------ | ------- |
| `build.sh` | build the image for the host arch (`--no-cache` supported) |
| `attach.sh` | interactive shell — or any command — in the folder's container |
| `spawn-pi-agent.sh` | `pi` in the folder's container |
| `check-remote-skills.sh` | warn when the image lacks remote skills the Dockerfile declares (run by spawn/attach; never fails) |
| `container-name.sh` | per-directory container naming (per-folder isolation) |
| `port-forward.sh` | ad-hoc host→container port forwarding (no restart) |
| `stop-all.sh` | stop/remove every `dotfiles-agent` container (incl. forwards); `--prune-deps` also drops the `node_modules` volumes |
| `install-aliases.sh` | install `agent-*` zsh aliases (idempotent) |
| `host-notify/install.sh` | install macOS notification bridge (LaunchAgent) |
| `docker-compose.yml` | declarative alternative to the shell scripts |

## Build prerequisites

`build.sh` requires per-machine files that are gitignored (they hold secrets)
and fails fast if they're missing:

- `pi/models.json` — models + API keys; the image is unusable without it
- `pi/mcp.json` — MCP server definitions the image rewrites at build time

Optional and legitimately absent: `dotfiles-agent/certs/` — drop your
corporate CA certificates there to have the image trust internal HTTPS; see
[Reaching the corporate network](#reaching-the-corporate-network-vpn-internal-cas).

### Optional: corporate npm registry (Artifactory)

`build.sh` reads the host `~/.npmrc` and, if it defines a custom `registry=`
(e.g. a corporate Artifactory npm repo), mounts it into the build as a
BuildKit **secret** (`.npmrc`) — npm picks up the registry + auth from it.
The secret lives only for the duration of each `npm install` step and is
**never baked into a layer**; the corporate URL stays in the host npmrc,
out of git.

Reachability is probed before the build: if the registry host is unreachable
(e.g. Artifactory with VPN off), `build.sh` falls back to public npmjs by
mounting an empty npmrc. The same machine builds both inside and outside the
VPN with no manual switch.

- `AGENT_PUBLIC_REGISTRY=1 ./build.sh` — force public npmjs regardless of npmrc.
- No `~/.npmrc` (or no `registry=` line) → public npmjs, unchanged.
- `docker compose build` does **not** probe: it defaults to public npmjs
  (`NPMRC_FILE=/dev/null`). Set `NPMRC_FILE=$HOME/.npmrc` to use the host
  registry via compose (no fallback — prefer `build.sh` off-VPN).

Only npm tarballs go through the registry. agent-browser's native CLI is an
npm optional dep, so it is covered too; Playwright browsers come from a
separate mirror (`PLAYWRIGHT_DOWNLOAD_HOST`, npmmirror). Runtime `pi update`
uses public npmjs unless a registry is configured in the container separately.

Go works the same way: `build.sh` forwards the host `$GOPROXY` (e.g. an
Artifactory Go proxy exported in `~/.zshrc`) as a build arg. Both `go install`
modules **and the Go toolchain itself** are fetched through it — the toolchain
as the `golang.org/toolchain` module zip, not the slow go.dev/dl tarball.
Unset → public `proxy.golang.org`. The corporate URL stays in the host shell
env, out of git.

Two corporate-proxy caveats handled in the Dockerfile: `GOSUMDB=off`
(Artifactory's sumdb proxy serves an unverifiable tree note, which otherwise
blocks every `go install` — integrity rests on the trusted proxy), and the Go
tools are **pinned** rather than `@latest` (Artifactory caches stale
`@latest`/`@v/list` metadata, and proxy.golang.org is unreachable from the
build). Bump the pins like golangci-lint / lazygit. gopls v0.24.0 needs
Go ≥ 1.27, so the toolchain is 1.27.x.

## Quick start

```bash
./install-aliases.sh   # once: adds agent-spawn/attach/fwd/stop to ~/.zshrc
agent-spawn            # pi agent in the folder's container
agent-attach           # bash shell in the same container
agent-stop             # teardown every dotfiles-agent container
agent-stop --prune-deps # …and throw away the installed node_modules trees
```

Each script derives the container name from the folder path, so the same folder
always maps to the same container, and different folders never share (or kill)
one another's containers.

`attach.sh` extras: `--build` (force rebuild) and `-- CMD` to run a specific
command (`attach.sh -- pi` is equivalent to `spawn-pi-agent.sh`).

### A launch never kills a running container

Port map, network mode, `AGENT_DOCKER_ARGS` and the mount set are all fixed at
`docker run` time, so changing one means destroying the container — and a
running container holds live agent sessions. So a launch that finds a mismatch
**reports it and exits** instead; pass `--recreate` (both scripts) to accept the
destruction, or stop the agents first. With no container running, mismatched
config is reconciled silently, and a stopped container is migrated on the next
launch. `--recreate` on its own is the deliberate "give me a fresh container"
escape hatch (after an image rebuild, or to migrate a container created with the
tmpfs `node_modules` mount).

## Inter-agent coordination

Inter-agent coordination is via subagents and the issue-resolver UI; the
rooms package (`pi-agents-talk-to-each-other`) was removed.

## Port forwarding

A container's `-p` mapping is fixed at `docker run` time. There are two
complementary workflows for exposing a dev server (e.g. a live-reload frontend)
to the host.

### 1. Declared ports — `-p HOST:GUEST`

Pass `-p` to `agent-spawn` / `agent-attach`:

```bash
agent-attach -p 3000:3000               # host 3000 → container 3000
agent-spawn  -p 8080:4173 -p 3000:3000  # multi / asymmetric (host:container)
agent-attach -p 9090:3000               # changed map → exits if the container runs
agent-attach -p 9090:3000 --recreate    # …and recreates it once you accept that
```

Rules:

- bare `PORT` means `PORT:PORT` (so `-p 3000` ≡ `-p 3000:3000`)
- **stateless**: when `-p` is passed, the script diffs the requested map against
  the container's live `docker inspect` mapping and recreates **only on
  mismatch**. Re-running with no `-p` leaves existing ports untouched, so a bare
  `agent-attach` never clobbers a container that already has ports.
- **never silently destructive**: on mismatch while the container is running the
  script prints what differs and exits — see
  [A launch never kills a running container](#a-launch-never-kills-a-running-container)
- recreation is cheap and safe: workspace + sessions + memory + `node_modules`
  are volumes; skills are re-synced from the repo on every launch

### 2. Ad-hoc forwards — `agent-fwd`

For a port you didn't declare up front (a `vite` dev server you just launched),
publish it into a *running* container via a shared-network-namespace sidecar —
no restart:

```bash
agent-fwd up 3000        # host 3000 → container 3000
agent-fwd up 8080:3000   # host 8080 → container 3000
agent-fwd list
agent-fwd down 3000      # remove one (by host port)
agent-fwd down           # remove all forwards for this folder
```

Notes:

- requires the target container to be **running** (`agent-spawn` / `agent-attach`
  first)
- forwards are disposable sidecars named `<container>-fwd-<hostport>`; they're
  cleaned up by `agent-stop` too
- `issue-resolver/bin/up.sh` (in-container) starts the issue-resolver backend
  (`:8080`) + Vite (`:5173`) and prints the exact host command to publish the
  UI — `agent-fwd up 5173:5173`

### Gotchas

- **fixed ports only** — `-p 0:PORT` (random ephemeral host port) is
  unsupported: the stateless diff would see a different assigned port each run
  and recreate forever
- the in-container dev server must listen on `0.0.0.0` (not `127.0.0.1`) for
  host access to reach it

## Reaching the corporate network (VPN, internal CAs)

**VPN routes already work.** Docker Desktop NATs container traffic through the
macOS host, and the host owns the VPN routes and its DNS, so a container on the
default bridge resolves and connects to internal addresses (verified: an
internal `10.x` host and a `172.31.x` host both accept TCP from the container,
including `:22`). `--network-host` does **not** add anything here: it moves the
container into the Linux VM's namespace, not macOS's, so no `utun` interface
appears — while still making `-p` unusable. Reach for it only for port-scanning
style needs, never as a VPN fix.

**What actually fails is certificate trust**, and it fails in two separate
stores that do not know about each other:

| Store | Readers | How it gets your CA |
| ----- | ------- | ----------------- |
| OpenSSL (`/etc/ssl/certs/ca-certificates.crt`) | `git`, `curl`, `openssl`, chromium/Playwright | `*.crt` in `/usr/local/share/ca-certificates/` + `update-ca-certificates` |
| **Node's built-in Mozilla bundle** | `node`, `npm`, `yarn`, pi and its MCP servers | **only** `NODE_EXTRA_CA_CERTS` — `update-ca-certificates` does not touch it |

That second row is why `yarn install` against an internal registry dies with
`SELF_SIGNED_CERT_IN_CHAIN` on a machine where `curl` to the same URL succeeds.

### Adding your CA: the `certs/` drop folder

Drop any root/intermediate certificates into `dotfiles-agent/certs/` — **any
file names**, `*.pem` or `*.crt`, several files allowed — then run `build.sh`.
The image build:

- installs each certificate into the OpenSSL store (renamed to `*.crt`, which
  the Debian hook requires — it ignores other extensions silently)
- concatenates them into one bundle for Node and points
  `NODE_EXTRA_CA_CERTS` at it

The folder is gitignored (only `.gitkeep` is tracked) and is **legitimately
empty on a machine with no corporate CA**: the build step is fully conditional,
prints `CA: 0 extra certificate file(s) trusted`, and succeeds — that is the
normal case, not a failure. `build.sh` also `mkdir -p`s the folder so the
`COPY` cannot fail, and refuses to build if a **private key** was dropped in
there (certificates only).

Verify after a rebuild:

```sh
agent-attach -- bash -lc '\
  echo "bundle: $(grep -c "BEGIN CERTIFICATE" "$NODE_EXTRA_CA_CERTS") cert(s)"; \
  openssl s_client -connect <internal-host>:443 -servername <internal-host> \
    </dev/null 2>/dev/null | grep "Verify return code"; \
  node -e "require(\"https\").get(\"https://<internal-host>/\",r=>console.log(\"node OK\",r.statusCode)).on(\"error\",e=>console.log(\"node FAIL\",e.code))"'
```

All three must pass: a `Verify return code: 0` with a failing `node FAIL` means
only one of the two stores got the certificate.

### `AGENT_DOCKER_ARGS` — per-machine flags without a rebuild

`attach.sh` and `spawn-pi-agent.sh` pass this variable straight to `docker run`
when they **create** a container. Changing it needs a recreate (the value is
stored as a label and diffed on each launch, like ports and network mode), so a
running container makes the launch **exit** until you pass `--recreate`. Set it
before spawning anyway: an agent already running inside cannot pick up new DNS
or proxy settings. Arguments are word-split, so none may contain spaces.

| Situation | Flags |
| --------- | ----- |
| Internal name does not resolve in the container but does on the host (VPN split-DNS the VM never learns) | `AGENT_DOCKER_ARGS="--dns <corp-dns-ip>"` |
| One known host, no DNS at all | `--add-host <name>:<ip>` |
| Host reaches the network through an HTTP(S) proxy (`scutil --proxy`) rather than a tunnel | `-e HTTPS_PROXY=http://host.docker.internal:<port>` (the proxy must not bind `127.0.0.1` only) |
| Access requires the VPN client itself (client certificate / device posture) | `--cap-add NET_ADMIN --device /dev/net/tun` plus an in-container client — the image has neither by default |

### Do not disable verification instead

`NODE_TLS_REJECT_UNAUTHORIZED=0`, npm `strict-ssl false`, `git config
http.sslVerify false` and `curl -k` all turn off checking **every** connection
the tool makes, silently, for the whole container. They also hide the real
problem, which is almost always a missing certificate. Add the certificate.

## Workspace isolation

By default the container mounts the host folder read-write, which means
`node_modules` (and its native binaries, caches, etc.) would be shared between
host and container — the container could modify or corrupt host dependencies.

To prevent this, `agent-spawn` and `agent-attach` **shadow `node_modules`** with
a **named volume per folder** (`agent-node-modules-<container>`), mounted with
`volume-nocopy` so Docker does not seed it from the host tree. A fresh volume is
root-owned, so the scripts `chown` it to the host uid/gid right after creating
the container — otherwise installs fail with `EACCES`. The volume outlives the
container, so recreating one to change ports or flags costs no reinstall; it is
removed only by `agent-stop --prune-deps`.

Nothing is installed for you: run `npm install` yourself when
a repo needs dependencies. To keep a carried-over tree from going stale
silently, every launch compares the workspace `package-lock.json` hash against a
marker in the volume and warns (never auto-installs) when the tree is empty or
older than the lock. Repos that vendor their own toolchain (the issue-resolver
pins its own `package.json` per subproject) are unaffected.

Note: Docker needs the mount target to exist and will create an **empty**
`node_modules` directory on the host if it's missing. It's always empty (the
volume lives above it) and is gitignored in practice, so it's harmless.

### Why not a tmpfs

A tmpfs (`--tmpfs /home/agent/workspace/node_modules`) was tried first and is
wrong here for two reasons. It makes every container recreate throw away a full
install — turning a routine `-p` change into a minutes-long `npm ci` — and it
cannot be detected after the fact: `docker inspect` reports `bind` and `volume`
mounts in `.Mounts` but **not** mounts created with `--tmpfs` (those live in
`.HostConfig.Tmpfs`), so a reconcile check reading `.Mounts` sees "no mount" on a
container that has one and destroys it on every single launch. `docker-compose.yml`
carries the same volume (nocopy long syntax) and needs the one-time `chown`
documented there.

### Extending the shadow list

Set `AGENT_SHADOW_DIRS` to a space-separated list of workspace-relative
directory names to also isolate from the host:

```bash
AGENT_SHADOW_DIRS=".next dist .turbo" agent-spawn
```

Each entry gets its own tmpfs and is fully private to the container.

## Desktop notifications

Pi (host session or inside a `dotfiles-agent` container) pushes **completion**
and **waiting-for-input** events to macOS Notification Center:

- `host-notify/server.mjs` is a loopback HTTP bridge that turns a
  `POST /notify` into an `osascript display notification`. Binds
  `127.0.0.1:49151` by default (`PI_NOTIFY_PORT` / `PI_NOTIFY_BIND` override).
- `pi/extensions/notify-desktop.ts` fires on `agent_settled` ("Pi finished")
  and `ui_prompt_start` ("Pi needs you"). On the host it posts to `127.0.0.1`;
  inside a container it posts to `host.docker.internal` (Docker Desktop
  forwards that to the host loopback).

Install the host bridge once:

```bash
./host-notify/install.sh   # LaunchAgent; starts at login, auto-restarts
```

Health check: `curl http://127.0.0.1:49151/health`.

Notes:

- "Pi needs you" is a **persistent alert** (stays until you click OK);
  "Pi finished" is a banner that auto-dismisses.
- Each notification is labelled with its source: the folder basename for
  containers — `spawn-pi-agent.sh` / `attach.sh` pass it as `PI_NOTIFY_LABEL`
  (at create time and on every exec), and `docker-compose.yml` sets it via
  `environment:` (default `dotfiles-agent`; set it to the workspace folder
  basename when `WORKSPACE` points elsewhere) — the same key as the
  `~/.pi-notify/<label>.attach` file the bridge reads for focus detection (it
  only judges whether the session is on screen; there is no Attach action) —
  and `host` for a host session. A pi started inside the container without
  that env falls back to the label `container`, which has no attach file, so
  its alerts are always deferred. Override with `PI_NOTIFY_LABEL`.
- The alert is **focus-aware**: the bridge shows it immediately only when the
  source session is *not* on screen (Alacritty not frontmost, or the labelled
  tmux session has no attached client). If you're looking right at that
  session, it waits a
  grace period (`PI_NOTIFY_ALERT_DELAY_MS`, default `120000`) and alerts only
  if you still haven't answered — replying cancels the pending alert. The
  reply body is `deferred`/`shown`, which is how the extension knows whether
  to arm the retry.
- The alert **body carries more context** than the banner: the prompt
  title/kind, the tail of Pi's last message (what it's asking about), and the
  working directory plus how long it has waited — rendered as separate lines
  (banners stay a single flattened line).
- On the host, Pi records its own tmux session under `~/.pi-notify/` so focus
  detection works there too; containers record it from `spawn-pi-agent.sh`
  (`record_tmux_session`, host-side, only inside tmux).
- **Bare `docker compose up` cannot record the attach file.** That recording
  is host-side tmux capture done by `spawn-pi-agent.sh`; compose has no hook
  to run host commands, and the container cannot see the host's tmux. The
  compose container still posts labelled notifications (`PI_NOTIFY_LABEL`),
  but without `~/.pi-notify/<label>.attach` the bridge counts the session as
  focused, so every alert waits out the grace period instead of showing
  immediately.
  Prefer `agent-spawn` / `agent-attach`. If you stay with compose, record the
  session manually from the host tmux session you want to attach to — the
  same file and format `record_tmux_session` writes:

  ```bash
  mkdir -p ~/.pi-notify
  tmux display-message -p '#{session_name}' > ~/.pi-notify/dotfiles-agent.attach
  ```

- Message bodies are flattened from markdown to plain text and trimmed at a
  word boundary, so a cut never strands `**`/`]`/`)` fragments.
- The extension is baked into the image from `pi/extensions/`, so **rebuild**
  (`build.sh` / `agent-attach --build`) to pick it up in an existing image.
- The first notification may require allowing the terminal / Script Editor in
  **System Settings → Notifications**.

## Skills

Skills reach the container from two sources, merged in
`/home/agent/.agents/skills`; the pi-lens package adds four more of its own.

### The `skill` tool

Pi has no skill tool: it advertises skills as name + description + file path and
says "read it when the task matches". Measured over 451 recorded sessions, 16 %
opened a skill file, and in 61 % of those the human had named the skill — the
description alone almost never won. `pi/extensions/skill-tool.ts` adds the
missing tool: `skill({ id })` returns that skill's instructions, accepts an id
the user named, carries the skill's directory so relative references resolve,
and does not paste a skill twice. Its description enumerates what a step is
allowed to call.

- `PI_SKILL_ALLOW=clean-code:tdd` limits the advertised set and is the same list
the issue-resolver passes as `--skill` (`skillAllowList` in its `rpc-spawn.ts`);
the variable set but empty means **no** skills, unset means all discovered ones.
While the variable is set the extension also **blocks** a tool call whose
arguments name `…/skills/<id>/` for an id that is not on the list — otherwise
the allowlist would be advisory, and a step that wanted a skill it was not
given could just `read` its `SKILL.md` (one did, via `sed -n`).
- `PI_SKILL_ROOTS=/a/skills:/b/skills` adds discovery roots on top of
  `~/.pi/agent/skills`, `~/.agents/skills`, `~/.claude/skills`, the pi-lens
  package and the project's `.pi/skills` / `.agents/skills`.
- Baked in from `pi/extensions/` like every other extension, so an existing
  image needs `build.sh`; a host session picks it up on `/reload`.

- **Remote skills** are installed into the image at build time (the `skills` CLI fetches codeload tarballs; `glyph` is sparse-cloned and `clean-code` curl'd) and baked in.
- **Repo skills** in `agent-skills/` are also baked in by the Dockerfile, and —
  because the image is only rebuilt on demand — `agent-spawn` / `agent-attach`
  re-sync `agent-skills/` into the container on **every launch**.

So a new skill (a `SKILL.md` dropped under `agent-skills/<name>/`) shows up on
the next launch with **no rebuild**. To also bake it into the image for fresh
`docker run` / `docker compose` containers, run `build.sh` (or
`agent-attach --build`).

The reverse asymmetry is the dangerous one: a skill **added to the Dockerfile
list** cannot reach a container from the current image at all — the launch
overlay only ships `agent-skills/`. Anything that injects such a skill into a
prompt (the issue-resolver `pr` step injects `~/.agents/skills/pr/SKILL.md`)
then injects an **empty string** and the agent works with no doctrine, loudly
silent. `agent-spawn` / `agent-attach` therefore run
`check-remote-skills.sh` after the overlay: it re-reads the same
`set -- "repo:subpath"` list the build consumes, checks each name inside the
container and prints a `WARNING` with the missing names plus a pointer to
`build.sh`. It never fails the launch — a partial image should be loud, not
fatal.

**The subagent extension is re-linked on every launch.** The Dockerfile stages
`pi/` with `tar`, so `pi/extensions/subagent/{index,agents}.ts` land in the agent
dir as **copies**: a repo edit to the extension then stays invisible until a
rebuild, and a step agent runs stale code while the prompts already name
children only the new code knows. That is exactly how a roster change reached
the prompts but not the tool — the agent got `Unknown agent` for every child and
silently fell back to the operator's own agents. `agent-spawn` / `agent-attach`
therefore symlink the mounted repo version over the baked copies when
`/home/agent/workspace/pi/extensions/subagent/` is present, and leave the copies
alone when it is not. `issue-resolver/bin/smoke.mjs` refuses to run when the
installed extension differs from the repo one, so the drift cannot pass
unnoticed again.

### Repo skills (`agent-skills/`)

| Skill | Purpose |
| ----- | ------- |
| `artifact-style` | How to shape a deliverable for a human — glyph, self-contained, no model names; overrides design skills |
| `container-environment` | What this container is; what to suggest about the runtime |
| `issue-resolver-ops` | Runtime ops for the issue-resolver backend — live DB, stuck step, which prompt reached an agent |
| `refine` | Тонкий адаптер над remote-скиллом `grilling` (метод — там) плюс план для шага `refine` в issue-resolver (на него ссылается `issue-resolver/prompts/step-refine.md`) |

### Remote skills (installed at build time)

| Skill | Source | Purpose |
| ----- | ------ | ------- |
| `agent-browser` | vercel-labs/agent-browser | Browser automation CLI |
| `caveman` | juliusbrussee/caveman | Terse caveman voice |
| `clean-code` | sickn33/agentic-awesome-skills | Clean Code principles |
| `code-review` | mattpocock/skills | Standards + spec review, in parallel |
| `codebase-design` | mattpocock/skills | Deep-module design vocabulary |
| `domain-modeling` | mattpocock/skills | GLOSSARY.md + ADR workflow |
| `diagnosing-bugs` | mattpocock/skills | Reproduce-first loop for hard bugs and perf regressions |
| `verification-before-completion` | obra/superpowers | “done” means the command ran and passed |
| `find-skills` | vercel-labs/skills | Discover/install skills via the `npx skills` CLI — interactive-only, not for issue-resolver steps |
| `frontend-design` | anthropics/skills | Distinctive visual design for human-facing artifacts |
| `glyph` | yonatangross/orchestkit | ASCII-art answers (verdict first, one render per answer) |
| `grilling` | mattpocock/skills | Design-tree interview; `wayfinder` calls it, `refine` adapts it |
| `megacave` | juliusbrussee/caveman | `/caveman wenyan` register — user-typed only |
| `ponytail` | dietrichgebert/ponytail | Lazy-senior minimal-change mode |
| `pr` | mattpocock/skills | MR/PR body shape (`Summary`/`Evidence`/`Merge Danger`); injected into the issue-resolver `pr` step — our own fork was deleted |
| `retro` | mattpocock/skills | Session retrospective |
| `tdd` | mattpocock/skills | Test-driven development |
| `teach` | mattpocock/skills | Teach a concept inside the workspace |
| `theme-factory` | anthropics/skills | Theme palettes for HTML/doc artifacts (no external fonts) |
| `to-questionnaire` | mattpocock/skills | Turn a decision into a questionnaire |
| `ultracave` | juliusbrussee/caveman | `/caveman ultra` compression — user-typed only |
| `wayfinder` | mattpocock/skills | Plan huge work as decision tickets |
| `web-design-guidelines` | vercel-labs/agent-skills | Web Interface Guidelines review |
| `writing-for-agents` | mattpocock/skills | Writing docs for agents (was `writing-great-skills`) |

### pi-lens built-in skills

Shipped inside the `pi-lens` npm package (not in `~/.agents/skills`):
`pi-lens-ast-grep`, `pi-lens-lsp-navigation`,
`pi-lens-write-ast-grep-rule`, `pi-lens-write-tree-sitter-rule`.

Don't trust any skill count written in prose — recount it. Remote skills the
build bakes (the names come from the same block the build loop reads, and the
mapping matches it: a `.` subpath means the repository's own basename):

```sh
sed -n '/&& set --/,/&& repos=/p' dotfiles-agent/Dockerfile \
  | grep -oE '"[^"]+:[^"]+"' | tr -d '"' \
  | awk -F: '{n = ($2 == "." ? $1 : $2); sub(".*/", "", n); print n}' \
  | sort -u
echo clean-code glyph      # fetched outside the CLI list (raw curl / sparse clone)
ls ../agent-skills         # repo skills, overlaid on every launch
docker exec <container> ls /home/agent/.agents/skills   # what actually exists
```

A grep over the whole Dockerfile is wrong: it also matches quoted `a:b` strings
in error messages and tarball URLs (54 "names" instead of the real set).
Deleting a repo skill does **not** remove it from containers that already have
it — the launch overlay adds, it never prunes; prune by hand and drop the
source from the Dockerfile. Remote skills whose source path vanished upstream
(e.g. the `writing-great-skills` → `writing-for-agents` rename) now fail the
build instead of being dropped silently, and skills added to that list after
the last build are reported by `check-remote-skills.sh` on every launch.

## Known issues & maintenance

### Zombie processes

The container accumulates `<defunct>` pid-table entries. Orphaned
`chrome-devtools-mcp` trees (`npm exec` → `sh` → server), `esbuild` and
`chrome-headless` children are not reaped by anything, so a long-lived
container was observed with **1900+ zombies**. They hold no CPU/RAM, but they
consume PID-table slots and clutter `ps`.

The image ships **tini** as the entrypoint (`ENTRYPOINT ["/usr/bin/tini", "--"]`)
so newly created containers reap orphans. The launch scripts override that
entrypoint (`--entrypoint sleep`), so `spawn-pi-agent.sh` and `attach.sh`
now pass **`--init`** as well, which gives the container the same docker-init
(tini) reaper at PID 1; `docker-compose.yml` only overrides `command`, so it
already gets the image entrypoint. An already-running container cannot
be fixed in place: recreate it (`agent-stop`, then `agent-spawn`/`agent-attach`).

### Duplicate MCP servers (per-agent spawn)

Every `pi` agent spawns its own `chrome-devtools-mcp` / `web-search-mcp`
process tree, so N agents means N copies of each — there is no sharing between
agents. This is a Pi / MCP lifecycle limitation, not a container misconfig.

### Cache cleanup

Caches under `/home/agent/.cache` and `~/.npm` grow large; the Dockerfile now
prunes them in the build layer. To reclaim space in a running container:

```bash
npm cache clean --force
rm -rf ~/.cache/yarn/v6 ~/.cache/go-build/*
```

Notes:

- `~/.npm/_npx` is a separate npx execution cache (not touched by
  `npm cache clean`). Leave it while `chrome-devtools-mcp` servers are
  running; they resolve modules from it lazily.
- `~/.pi/agent/sessions` is a **shared** volume (`agent-sessions`), so pruning
  old sessions deletes history for every container using the volume.

## Long-term memory

Pi remembers across sessions with
[`pi-memory`](https://pi.dev/packages/pi-memory) — plain-markdown
`MEMORY.md`, daily logs, and a scratchpad. The store path comes from
`PI_MEMORY_DIR`, which the image sets to `~/.pi/agent/memory`, so
`docker exec` shells and the agent agree on it.

Durable storage follows the sessions pattern: **one shared Docker volume**
(`agent-memory`) mounted at that path in every container, so all containers
share a single brain — the same way every container shares `agent-sessions`.

Implementation notes:

- the image pre-creates `~/.pi/agent/memory` (`mkdir -p`, owned by
  `agent`). A named volume mounted at a path the image does *not* have
  comes up `root:root`, and the agent user then cannot write to it.
- the mount point is the memory subdir, never `~/.pi/agent` itself: a
  volume there would shadow the baked `settings.json`, `models.json`,
  `mcp.json`, and `npm/` (the installed packages).
- `pi-memory` is installed at build time from the `BASE_PKGS` seed, using
  the same `pi update --extensions` run as the other extensions.

Caveats:

- `pi-memory` has **no per-project scoping** — everything it learns is
  global, so "use pnpm in this repo" is visible from every other repo.
  Per-repo facts belong in that repo's `AGENTS.md`.
- `memory_search` is **unavailable in the image**: qmd is deliberately not
  installed. Its GGUF embeddings peaked host CPU (no GPU passthrough from
  Docker Desktop on macOS), and with background indexing disabled even BM25
  keyword search returned nothing. pi-memory's durable store, session-start
  context injection and scratchpad all work without qmd; for keyword
  retrieval across memory files, grep `~/.pi/agent/memory` (e.g. `rg`)
  instead of `memory_search`.
- the host keeps its own store at `~/.config/pi/memory` (`PI_MEMORY_DIR`
  in `~/.zshrc`) — the volume is container-only. For one brain across
  host *and* containers, swap the volume mount for a bind of that dir:
  `-v "$HOME/.config/pi/memory:/home/agent/.pi/agent/memory"`.
- markdown memory is bind-safe; SQLite-backed extensions (e.g.
  `pi-hermes-memory`) are not — keep those on a named volume.
- concurrent containers write the same files and the extension takes no lock.
  Writes are small appends, so at worst an update is lost, never
  corrupted.

Rebuild (`build.sh` / `agent-attach --build`), then **recreate** existing
containers (`agent-stop`) — a container created before this change keeps
its old mount set and would keep memory inside the throwaway layer.

## Design notes

- **Recreation is the first-class "change" operation, but opt-in.** Docker
  fixes port mappings, capabilities, and the network namespace at create time,
  so recreation is how any of those change. Because all durable state —
  workspace, sessions, memory, and now `node_modules` — is in volumes, the
  recreate itself loses nothing but the processes, which is exactly why it must
  not happen to a container that is running: the scripts refuse and ask for
  `--recreate`.
- **Mount reconciliation uses a label, not `.Mounts`.** `.Mounts` does not list
  tmpfs mounts created with `--tmpfs`, so a check built on it can only loop:
  recreate, relaunch, "still not a volume", recreate again — killing every agent
  in the folder on each launch. `agent.node-modules` is stamped at create time
  and read back, the same way `agent.docker-args-hash` works.
- **The sidecar is for throwaway forwards.** `--network container:X -p …`
  publishes a host port into a running container's existing netns without
  touching it, which is exactly right for "peek at the dev server now".
- **Per-directory naming prevents cross-folder clobbering**
  (`container-name.sh`), and `port-forward.sh` matches sidecars by exact name
  glob rather than Docker's loose `name=` regex filter (so folders like `app`
  vs `myapp` can't cross-match).
- **pi-lens auto-format is disabled in the image.** `~/.pi-lens/config.json`
  ships `format.enabled: false`, so pi-lens never reformats files on its own —
  formatting is the project's job (e.g. `eslint_d` as configured in the repo).
  A repo opts back in with `"format": { "enabled": true }` in its own
  `.pi-lens.json`.
