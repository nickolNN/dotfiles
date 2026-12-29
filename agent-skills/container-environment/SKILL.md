---
name: container-environment
description: >
  Describes the Docker container environment the agent is running
  in (the energiya image) and what to suggest to the user about it.
  Use when the user asks about the runtime environment, how to expose a dev
  server or port, what tooling is installed, whether work persists across
  container rebuilds/recreation, or how networking works here, or how to drive
  buran/energiya (two hard-separated host control panels — container ops vs
  flight ops — plus bootstrap verbs, in-container panels). Also
  consult before telling a user to install anything system-wide or write
  outside the mounted workspace.
---

# Container Environment (energiya)

What I'm running in, what's durable, and what I should suggest to the user.

## At a glance

| Fact | Value |
| ---- | ----- |
| Container image | `energiya` (Debian bookworm) |
| User / home | `agent` / `/home/agent` |
| Workspace | `/home/agent/workspace` — the host project folder, bind-mounted |
| cwd | `/home/agent/workspace` |
| Sessions | `/home/agent/.pi/agent/sessions` (named volume `agent-sessions`) |
| Skills | `/home/agent/.agents/skills` |

The container is **disposable**: it is created per project folder and
recreated whenever its config (ports, mounts) changes. Anything that must
survive has to live in the workspace or the sessions/skills volumes.

The host side is a **minimal bootstrap**: bash + docker only (no fzf, no
node), `energiya <verb>` as a plain docker CLI for any folder. No-args opens
one of **two HARD-SEPARATED zero-dependency control panels** (shared engine
`energ/bin/host-panel.sh`, `energiya_host_panel FOLDER MODE`, two separate
menus driven by `energiya_dispatch` / `buran_dispatch`; a vertical read loop +
ANSI printf, no fzf/node/tput) — they never mix action sets:

- `energiya` → the panel for the CURRENT folder, CONTAINER ops only: raise
  energi / raise with host inference (i — llama.cpp :18080) / enter the
  container console / forward a port / stop the container / status. Link b)
  «пульт бурана (dotfiles)» only when the folder has buran.
- `buran` → a LAUNCHER panel for the DOTFILES container, cwd-independent
  (repo root = `buran/..`), FLIGHT ops only: orbit / restart / land /
  telemetry / analog / the in-container flight panel — each `docker exec`'d
  inside, requiring the container running (else the hint «сначала подними
  энергию»). Link e) «панель энергии (dotfiles)» always jumps to the energiya
  panel (container ops live there).

The links are hierarchical (buran → its energiya via e; energiya → buran via
b when present). The menu is vertical (one item per line, selected highlighted):
arrow keys + Enter on bash ≥ 4, or type a number/letter (bash 3.2 falls back to
line input); q exits the WHOLE panel from any depth (`exit 0`), never bouncing
back to a parent. This mirrors the
separated inside panels. Host `buran <verb>` docker-exec's into the running
dotfiles container (`dock` = console) — buran logic never runs on the host. `install-cli.sh` links BOTH dispatchers into `~/.local/bin` on the host
and inside. `-h` prints the Russian help. The host launcher is portable — no
`realpath`/`sha256sum`/`mapfile`/`readlink -f`;
`energ/bin/portable.sh` provides `abspath_dir`/`hash256`/`hash8`.
`energiya launch` builds/starts this container and enters pi (`--no-pi` brings
up container + overlay without pi; `--buran` enters the in-container flight
panel).

The fzf TUI lives **inside** the container — two panels, different scope and
purpose: `energiya` no-args → the environment panel (панель окружения) —
container OVERVIEW (listening ports from `/proc`, buran services, tmux/pi
sessions) + entry links, in ANY energi container even without buran; `buran`
no-args → the flight panel — service CONTROL, dotfiles-only. The buran
apparatus is **dotfiles-only**: it runs only in the dotfiles repo
container, never elsewhere
(`orbit`/`restart`/`land`/`telemetry`/`analog` drive the local services,
`dock` execs pi); on the host `buran` is only the launcher described above.
Inside, `energiya <verb>` refuses with a hint — the environment panel and
`buran` are the in-container surfaces. Help is Russian: `help <verb>` and
per-verb `-h`.

## Toolchain (preinstalled)

- node 24 (npm), Go, python3, build-essential
- neovim, lua-language-server, lazygit
- LSPs / formatters / linters: `eslint_d`, `stylelint`,
  `typescript-language-server`, `bash-language-server`, `gopls`,
  `golangci-lint`, `delve`, …
- CLI: `git`, `gh`, `git-lfs`, `jq`, `ripgrep`/`rg`, `fd`, `fzf`, `htop`, `unzip`
- `nginx` (`nginx-light`) — run a repo's local proxy config natively;
  docker-in-docker does NOT work here. The compose-translation table and the
  non-root config recipe live in the `devops-recipes` skill.
- browser automation: MCP web tools first (websearch/webfetch), then
  `agent-browser` (system Chromium) as the fallback; playwright
  (chromium/firefox/webkit), puppeteer (shares the system Chromium via
  `PUPPETEER_EXECUTABLE_PATH`). Puppeteer's default launch dies with
  `No usable sandbox!` in the container — pass `args: ['--no-sandbox']`;
  playwright and agent-browser launch as-is. Browsers exist only for the
  Playwright version baked into the image (`PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`,
  plus build-time aliases), so a repo pinning another version fails on
  `browserType.launch: Executable doesn't exist at /opt/ms-playwright/<…>`.
  In a buran workspace, run
  `bash /home/agent/workspace/buran/bin/pw-browsers.sh <repo-dir>`
  (probes a launch through the repo's own Playwright; if the exact revision
  is missing it first aliases an installed build — instant, no download —
  and downloads only as a last resort); outside it, `npx playwright install chromium` in the repo.
- the pi coding agent itself + `pi-lens`, `pi-goal`,
  `pi-memory`, `pi-token-speed` (tokens/sec
  status-bar meter), `web-search-mcp`. The package list is the `BASE_PKGS`
  seed in `energ/Dockerfile`, not the host's `pi/settings.json`:
  finalize overwrites `packages` with what the seed installed, so a package
  added only on the host is missing in the container until the seed lists it
- baked remote skills: agent-browser, caveman, clean-code, code-review,
  codebase-design, diagnosing-bugs, domain-modeling, find-skills,
  frontend-design, glyph, grilling, megacave, ponytail, pr, retro, tdd, teach,
  theme-factory, to-questionnaire, ultracave, verification-before-completion,
  wayfinder, web-design-guidelines, writing-for-agents
- repo skills (re-synced every launch): artifact-style, container-environment,
  devops-recipes, buran-ops, refine

Both lists are a snapshot, not a contract — **no count is trustworthy**, and a
skill added to the Dockerfile after the last image build is missing until a
rebuild (`energiya preflight` warns about exactly that on every launch).
`energ/Dockerfile` is the authoritative list; the recount command lives
in `energ/README.md` → Skills.

pi-lens ships with auto-format **disabled** in the image
(`~/.pi-lens/config.json` → `format.enabled: false`), so formatting is left to
each project's own tooling (e.g. `eslint_d`). A repo can opt pi-lens
formatting back in with `"format": { "enabled": true }` in its own
`.pi-lens.json`.

## Durable vs ephemeral

| Storage | Survives recreate? |
| ------- | ------------------ |
| `/home/agent/workspace` | Yes — bind-mounted from the host |
| `/home/agent/.pi/agent/sessions` | Yes — named volume |
| `/home/agent/.agents/skills` | Yes — baked into the image, then re-synced from the repo's `agent-skills/` on every `energiya launch` / `energiya dock` |
| Everything else (`apt-get`, `/tmp`, other paths) | **No** — lost on recreate |

So: never `apt-get install` something the user will need again without also
noting it must be baked into `energ/Dockerfile` (then `energiya assemble`).
Warn the user before writing anything important outside the workspace.

## Networking & ports

- One container per project folder; the name is derived from the folder path.
- Port mappings are fixed at container create time. Two ways to expose a dev
  server (live-reload frontend etc.):
  - **Declared** — `energiya launch -p HOST:GUEST` / `energiya dock -p HOST:GUEST`
    (repeatable; bare `PORT` ≡ `PORT:PORT`). Re-running with the same `-p`
    recreates the container only if the map changed; omitting `-p` keeps
    existing ports.
  - **Ad-hoc** — `energiya channel up|down|list HOST:GUEST`: a sidecar publishes a
    port into a *running* container with no restart.
- The in-container server must listen on `0.0.0.0` (not `127.0.0.1`) for the
  host to reach it.
- Host-local inference (llama.cpp on `:18080`): the host energiya panel's i)
  item launches with host access. Linux → `--network-host`, reach it at
  `http://127.0.0.1:18080` (works even when llama.cpp binds loopback only);
  macOS → plain launch, `http://host.docker.internal:18080` already forwards
  to the Mac's loopback (`--network-host` enters the VM, not macOS — useless
  there).
- Optionally: `energiya channel down` removes all forwards for the folder;
  `energiya abort` tears down every `energiya` container and its forwards.
- Corporate VPN traffic **does** reach the container: Docker Desktop NATs
  egress through the macOS host, which owns the VPN routes and DNS, so internal
  addresses resolve and connect from the default bridge (no `--network host`
  needed — and it would not help, it enters the Linux VM's namespace, not
  macOS's, so no `utun` shows up).
- What is missing by default is **trust**, not routing: internal sites are
  issued by a corporate CA that neither store knows. The image reads
  certificates of any name from `energ/certs/` at build time
  (`energiya assemble`) and feeds both stores — OpenSSL (`git`/`curl`/chromium) and
  Node's own bundle via `NODE_EXTRA_CA_CERTS` (`npm`/`yarn`/pi/MCP, which
  `update-ca-certificates` never fixes). An empty folder is the normal case.
- `NET_ADMIN`/`tun` are not granted, so an in-container VPN client is not
  available; per-machine flags (`--dns`, `--add-host`, `-e HTTPS_PROXY=…`) go
  through `AGENT_DOCKER_ARGS` — see `energ/README.md`.
- Never suggest disabling verification (`NODE_TLS_REJECT_UNAUTHORIZED=0`, npm
  `strict-ssl false`, `git http.sslVerify false`, `curl -k`): it turns off
  TLS checking for every connection in the container and hides a missing CA.

## What to suggest to the user

| The user wants to… | Suggest… |
| ------------------ | -------- |
| View a dev server / live reload from the host | `energiya channel up HOST:GUEST` (ad-hoc) or restart with `energiya launch -p HOST:GUEST`; remind them to bind `0.0.0.0` |
| Use the host's local inference (llama.cpp :18080) inside the container | host `energiya` panel → i) «поднять энергию + инференс хоста». Linux: `--network-host` → `http://127.0.0.1:18080`; macOS: `http://host.docker.internal:18080` (works by default) |
| Work in a different project | run `energiya launch` / `energiya dock` from that folder — it gets its own container |
| Start from a bare host | install docker only, then `energiya launch` in the project folder — the portable launcher needs no fzf/node on the host and enters pi in the full dev environment |
| Control the buran flight | inside the dotfiles container: `buran orbit` / `restart` / `land` / `telemetry` (`dock` → pi); no args opens the flight panel (service control, dotfiles-only). From the host: `buran` no-args opens the dotfiles FLIGHT control panel (flight ops only; container ops are in the energiya panel, e link) and `buran <verb>` docker-exec's inside (hint if the container is stopped), or `energiya launch --buran` enters the flight panel directly |
| Reset or clean up | `energiya abort`; containers are recreated on the next launch/dock |
| Keep something after a rebuild | put it in the (mounted) workspace, or bake it into the Dockerfile + `energiya assemble` |
| Add a new skill | drop a `SKILL.md` under `agent-skills/<name>/`; it re-syncs into the container on the next launch (no rebuild needed). A skill added to the **Dockerfile** list instead needs a rebuild — the launch overlay cannot add it, and `energiya preflight` warns about that on every launch/dock |
| Remove a skill | delete it from `agent-skills/` **and** from `~/.agents/skills/` in every running container — the launch sync only adds, it never prunes; a skill baked into the image also needs its Dockerfile entry dropped + a rebuild |
| Commit but git identity is missing | `git config --global user.name/email`; prefer setting it on the host (mounted read-only) so it persists |
| Automate a browser / scrape / test a web app | MCP web tools first (websearch/webfetch); fall back to `agent-browser` (see the agent-browser skill) or playwright/puppeteer. Playwright browser binaries: only the image's own version, plus aliases — a repo's other version needs `buran/bin/pw-browsers.sh` (buran workspace) or `npx playwright install chromium` |
| Know what version of a tool is installed | run `<tool> --version`; the toolchain above is the reference |
| Reach an internal/VPN-protected host, or `SELF_SIGNED_CERT_IN_CHAIN` on `yarn`/`npm` | routing already works; the gap is trust. Put the corporate CA in `energ/certs/` (any file names) and rebuild — never disable TLS verification (no `strict-ssl false`, no `curl -k`, no `NODE_TLS_REJECT_UNAUTHORIZED=0`) |

## References

- `energ/README.md` — scripts, verbs, full port-forwarding docs
- `AGENTS.md` — repo conventions (keep docs synced with functionality)
- `energ/Dockerfile` — authoritative list of what's installed
