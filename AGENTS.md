# Dotfiles

Cross-platform terminal environment synced via git: macOS (MacBooks) and
Omarchy Linux. The repo is the source of truth; live config files are
manifest-driven symlinks (or generated copies) pointing into it.

## Conventions

- **Keep docs in sync with functionality.** When you change a script, config,
  or workflow, update the document that describes it in the same change — and
  treat a stale doc as a bug.
- **Keep skills in sync too.** A skill's `SKILL.md` (description and body) is
  documentation an agent reads: change the behaviour it describes in the same
  change.
- **Code comments: follow the nearest repo rule, and it wins.** The rule lives
  next to the code — `buran/AGENTS.md` allows **none**, so there no
  docstring and no `//`, and the non-obvious "why" goes to
  `buran/docs/DESIGN-NOTES.md`. A few comments are the fallback for repos that have
  no rule of their own, never a licence to add one where a repo says zero; a
  skill that likes explanatory comments (`clean-code`) loses to it. No Russian
  in code — not in a comment, docstring, or TODO. Russian stays only where it
  is data: UI labels, user-facing strings, test titles.

## Where the truth lives

This file is the index. Each subject has one authoritative document — read it
there instead of trusting a summary here:

| Subject | Document |
| ------- | -------- |
| Agent rules that apply everywhere | `GLOBAL_AGENTS.md` (`common/pi/AGENTS.md` is a symlink to it) |
| Sync vocabulary (managed file, adopt, capture, drift, layer, theme snapshot) | `GLOSSARY.md` |
| Settled design decisions and the machine-local list | `docs/DECISIONS.md` |
| Deferred work and its triggers | `docs/BACKLOG.md` |
| Mac deploy session runbook + gotchas | `docs/HANDOFF-MAC.md` |
| The container I run in: toolchain, ports, durability | the `container-environment` skill |
| Building and operating that container | `energ/README.md` |
| Corporate CA / VPN trust | `energ/certs/README.md` |
| The buran project | `buran/AGENTS.md`, then `buran/docs/DESIGN-NOTES.md` |

The configs themselves are authoritative for their own details —
`common/nvim/lua/`, `common/tmux/tmux.conf`, `common/alacritty/alacritty.toml`,
`.gitignore`, `macos/Brewfile`. Do not re-copy their contents into prose; it rots.

## Layout and sync

Three layers plus a theme snapshot:

- `common/` — shared terminal core: tmux, nvim, alacritty base, pi, cliamp,
  git, starship, lazygit, btop, zshrc.
- `macos/` — Brewfile, alacritty platform overlay.
- `omarchy/` — Linux only: hypr (bindings/looknfeel/autostart), shell.json,
  vendored `nickol.*` plugins, hooks, menu, alacritty platform overlay,
  third-party `plugins.manifest` + `bootstrap.sh`.
- `theme/active/` — the active Omarchy theme's generated per-app artifacts
  (alacritty.toml, pi.json, neovim.lua, btop.theme, colors.toml, theme.name).

`bin/dot` applies the platform manifest (`manifests/{linux,macos}.tsv`):

- `dot deploy` — link/copy/inject every manifest entry; on Linux also pushes
  the theme snapshot into live state. A regular file where a link belongs is
  captured into the repo **only if it is newer** (an Omarchy CLI wrote it via
  atomic mktemp+mv); otherwise the repo merge wins. Live files are backed up
  as `<path>.bak.<epoch>` before replacement.
- `dot status` — drift report: link integrity, dirty repo, theme snapshot vs state.
- `dot adopt LIVE REPO` — onboard an unmanaged live file into the repo + manifest.
- `dot theme capture|apply` — snapshot the active Omarchy theme into the repo,
  or push repo snapshot edits back into live state.

Platform detection: `$OMARCHY_PATH` / `/usr/share/omarchy` → linux; Darwin → macos.
The repo lives at `~/dotfiles` on both platforms; `~/.config` holds only live
links and state. Root compat symlinks are removed — live links point straight
at layer paths.

A post-update hook (`omarchy/hooks/post-update.d/dotfiles-deploy.hook`) runs
`dot deploy` + `dot status` after `omarchy update`, re-asserting links and
reporting drift. A theme-set hook (`20-dot-theme-capture`) snapshots the theme
on every switch.

## Theme

Linux (Omarchy) is the **theme authority**. `omarchy theme set <name>` generates
per-app colors into `~/.local/state/omarchy/current/theme/`; the theme-set hook
captures them into `theme/active/`; commit + push propagates to macOS, where
`dot deploy` wires the snapshot into alacritty/pi/nvim/btop. tmux and starship
use named terminal colors and follow the palette automatically. Manual edits
inside `theme/active/` are applied back to Linux state by `dot theme apply`.
The handmade hackerman theme is retired from active use (legacy fallback files
remain; cleanup is backlog).

## Setup

- **Linux (Omarchy):** `bin/dot deploy`; `omarchy/bootstrap.sh` clones
  third-party plugins from `omarchy/plugins.manifest`. zsh stack installed via
  `omarchy pkg add zsh fzf zsh-autosuggestions zsh-syntax-highlighting`.
- **macOS:** `brew bundle` from `macos/Brewfile`; `bin/dot deploy`; install
  JetBrainsMono Nerd Font (Brewfile cask). Neovim plugins auto-install
  (`:Lazy sync` to update). See `docs/BACKLOG.md` for the Mac deploy session.
- tmux prefix is `Ctrl-a` on both platforms (Omarchy's `Ctrl-Space` is taken by
  keyboard-layout switching); `Ctrl-a a` sends the prefix to a nested session.
  Bindings are the user's familiar **macOS set** (C-h/j/k/l panes, `"`/`%`
  splits, c new-window) shared by both platforms; the **look is Omarchy's**
  theme-aware statusline (named colors, COPY/PREFIX/ZOOM), kept maximally.
  Config splits into `common/tmux/{bindings,look}.conf` sourced by the platform
  entry points `macos/tmux.conf` / `omarchy/tmux.conf`. tpm/tmux-sensible removed
  (defaults explicit; restoring is backlog).
- Alacritty launches **tmux on macOS** (`zsh -l -c "tmux attach || tmux"`) but
  **plain zsh on Linux** (`zsh -l`) — Hyprland tiles independent windows there,
  so a shared tmux session would mirror every window and break tiling; tmux is
  manual on Linux. The `shell` key lives in the platform overlay. Font:
  JetBrainsMono Nerd Font, size 14, shared. Alacritty config splits into a common
  base + platform overlay (`platform.toml`), because imports replace arrays
  wholesale — keyboard/window/shell keys live in the overlay, not the base.
- Neovim is LazyVim: plugins in `common/nvim/lua/plugins/*.lua` plus
  `lazyvim.json` extras; Omarchy-only plugins live in `lua/plugins/omarchy/`
  guarded on `$OMARCHY_PATH`. Colorscheme is owned by the theme snapshot on
  both platforms. Agent integrations (pi terminal toggle, context send,
  `<leader>p*`) in `lua/plugins/pi-integration/` on the shared core in
  `lua/agent-integration/`.

## Shell

- Terminals on both platforms run **zsh** (`common/zshrc`, tracked), launched
  by Alacritty (tmux on macOS, plain zsh on Linux). The prompt is **starship**
  (`common/starship.toml`, the Mac look: cyan ❯), initialized in `common/zshrc`.
  The Linux system login shell stays bash (no chsh) so
  Omarchy's bash integration is untouched; `energ/install-cli.sh` symlinks
  both `energiya` and `buran` into `~/.local/bin` on the host and inside the
  container.
- Host panel TUI: the `energiya`/`buran` no-args host menu is a **pure-zsh
  selector** (`energ/bin/zsh-menu.zsh`: themed, arrows + type-to-filter), with
  bash orchestration (`panel_loop`) and a bash-menu fallback. Host deps are
  **docker + zsh only**; fzf and the rest live inside the container
  (`panel.sh` keeps the fzf `panel_run` engine).
- Zsh stack: `compinit` → fzf key-bindings → `zsh-autosuggestions` →
  `zsh-syntax-highlighting` (last, it re-wraps every ZLE widget). No plugin
  manager. Platform branches handle brew vs Arch paths; nvm lazy-loads from its
  `default` alias (never sources `nvm.sh` at startup) and is guarded on `~/.nvm`.
- In zshrc, assign to the `path` array, never the `PATH` scalar: `typeset -U
  path` only enforces uniqueness on array assignment.
- `~/.zshrc.local` (untracked) is sourced last for machine secrets/overrides.
- After editing zshrc, verify: `zsh -n common/zshrc` then a clean interactive start.
- The common zshrc is adopted from the live Mac config (the reference setup);
  machine-local overrides live in `~/.zshrc.local` (provider keys stay in the
  gitignored `models.json`).

## Pi

- **macOS:** `PI_CODING_AGENT_DIR=~/.config/pi` (set in zshrc); that path is a
  symlink to the repo's `common/pi/`, fully git-backed.
- **Linux:** `~/.pi/agent` stays the live agent dir; `dot deploy` links the
  repo-owned pieces (AGENTS.md, agents/, extensions/{subagent,question,
  skill-tool,notify-desktop}, themes/{hackerman,matrix}, skills).
  Omarchy-owned pieces stay machine-local: `extensions/omarchy` (package),
  `themes/omarchy-system.json` (linked to the theme snapshot), auth, models,
  mcp, sessions, memory.
- `common/pi/settings.partial.json` holds the only synced settings keys: the
  **retry policy** and `theme: "omarchy-system"`. `dot deploy` injects them
  (jq deep-merge) into the machine-local `settings.json`; every other key stays
  machine-local and runtime writes are preserved.
- `models.json` and `mcp.json` are **gitignored and hold secrets** — never
  commit them. `mcp.json` uses pi's built-in MCP support (disabled servers:
  `enabled: false`; a project `.pi/mcp.json` entry *replaces* the global one of
  the same name, with no merge).
- `settings.json` enables `codemode` through `"defaultTools": ["+codemode"]`.
- `common/pi/sync-thinking-rules.sh` syncs `reasoning`/`thinkingLevelMap` into
  `models.json` from pi's baked provider catalogs (`--dry-run` by default,
  `--write` to apply).
- Long-term memory is `pi-memory`: `~/.config/pi/memory` on the host
  (`PI_MEMORY_DIR`), the shared `agent-memory` volume inside containers.
- Runtime data (sessions, memory, npm, auth, caches) is gitignored.

## energiya

`energ/` builds the `energiya` image and the `energiya` dispatcher — the host
bootstrap and the in-container environment surface. Verbs group into folder
verbs (`launch`, `dock`, `channel`, `callsign` — default `$PWD`) and general
verbs (`assemble`, `abort`, `preflight`). On the host the prerequisites are
bash + docker only (no fzf, no node): `energiya <verb>` is a plain docker CLI
for any folder and no-args opens the zero-dependency **container control panel
for the current folder** (`bin/host-panel.sh`) — CONTAINER ops only (raise
energi, raise with host inference (llama.cpp :18080), container console, port
forward, stop, status); the b) link to the
buran panel appears only when the folder has buran. Hard separation from the
host `buran` flight panel — the two never mix action sets; docker-only
orchestration, help via `-h`. The host launcher is portable — no
`realpath`/`sha256sum`/`mapfile`/`readlink -f`; `energ/bin/portable.sh`
provides `abspath_dir`/`hash256`/`hash8`. `energiya launch` builds and starts
the folder's container and enters pi; `launch --no-pi` brings up container +
overlay without entering; `launch --buran` bootstraps energi for the dotfiles
repo root and enters the buran flight panel inside (host convenience — buran
itself never runs on the host). Inside the container (fzf baked into the image) no-args
opens the **environment panel** (панель окружения): container overview —
listening ports from `/proc`, buran services, tmux/pi sessions — in any
energi container, even without buran (the buran flight panel is service
control, dotfiles-only). Help is Russian: every verb has
`-h`, and `energiya help <verb>` works. Two things that bite:

- Containers are per directory and disposable; durable state is in volumes, so
  recreating one is cheap. Changing ports or `AGENT_DOCKER_ARGS` *recreates* it,
  killing whatever runs inside — set them before `energiya launch` / `dock`.
- `agent-skills/` is re-synced into the container on every `energiya launch` /
  `dock`, so a new skill needs no rebuild — but a skill added to the
  **Dockerfile** list does, and the launch overlay cannot add it.

The Dockerfile COPYs `common/pi/`, `common/nvim/` and the theme snapshot (`theme/active/pi.json` baked as the `omarchy-system` theme) (post-restructure paths).
Full detail: `energ/README.md`.

## buran

`buran/` holds the pipeline; `buran` is its dispatcher. The apparatus is
**dotfiles-only**: buran logic runs only inside the dotfiles repo's energiya
container — never in another folder's container, never on the host. On the
host `buran` is a **launcher** (bash + docker): no-args opens the
zero-dependency **dotfiles flight control panel** (`energ/bin/host-panel.sh`,
cwd-independent — repo root = `buran/..`) — FLIGHT ops only (orbit / restart /
land / telemetry / analog / the in-container flight panel), no container ops.
Hard separation from the energiya container panel: the e) link always jumps
to it (the carrier), and it links back via b) when the folder has buran.
Verbs (`orbit`/`land`/`telemetry`/`restart`/`analog`) `docker exec`
into the running dotfiles container (hint if stopped), `dock` opens its
console (`bash -l`). Energiya launches in any folder; buran only in dotfiles —
no container picker. For one-command entry from the host use
`energiya launch --buran`: it bootstraps energi and enters the flight panel
inside. Flight verbs, all executed in-container: `orbit` (взлёт:
backend + frontend up, wait for readiness), `restart` (перезапуск в полёте:
services only), `land` (посадка: stop the services — tearing the container down
is host-side `energiya`), `telemetry` (service status; `-f` tails logs),
`analog` (test flight), `dock` (`exec pi`). With no args INSIDE it opens the
flight panel — service control (fzf, shared frozen `energ/bin/panel-lib.sh`
engine). Russian help, `help <verb>`, per-verb `-h`.

## Branches

- `main` — stable dotfiles
- `feature/omarchy-merge` — the Omarchy sync merge (layers, dot, theme snapshot)
- `feature/lazyvim` — Neovim/LazyVim migration
