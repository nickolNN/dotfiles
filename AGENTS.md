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
  next to the code — `issue-resolver/AGENTS.md` allows **none**, so there no
  docstring and no `//`, and the non-obvious "why" goes to
  `docs/DESIGN-NOTES.md`. A few comments are the fallback for repos that have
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
| Building and operating that container | `dotfiles-agent/README.md` |
| Corporate CA / VPN trust | `dotfiles-agent/certs/README.md` |
| The issue-resolver project | `issue-resolver/AGENTS.md`, then `docs/DESIGN-NOTES.md` |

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
Root compat symlinks (`tmux → common/tmux`, etc.) keep pre-restructure Mac links
alive; their removal is deferred (`docs/BACKLOG.md`).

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
  The tmux config is Omarchy's theme-aware base plus OSC52 passthrough.
- Alacritty launches `zsh -l -c "tmux attach || tmux"` on both platforms, so
  tmux is always the outer shell. Font: JetBrainsMono Nerd Font, size 14, shared.
  Alacritty config splits into a common base + platform overlay
  (`platform.toml`), because imports replace arrays wholesale — keyboard/window
  keys live in the overlay, not the base.
- Neovim is LazyVim: plugins in `common/nvim/lua/plugins/*.lua` plus
  `lazyvim.json` extras; Omarchy-only plugins live in `lua/plugins/omarchy/`
  guarded on `$OMARCHY_PATH`. Colorscheme is owned by the theme snapshot on
  both platforms. Agent integrations (pi terminal toggle, context send,
  `<leader>p*`) in `lua/plugins/pi-integration/` on the shared core in
  `lua/agent-integration/`.

## Shell

- Terminals on both platforms run **zsh** (`common/zshrc`, tracked), launched
  by Alacritty into tmux. The Linux system login shell stays bash (no chsh) so
  Omarchy's bash integration is untouched; `~/.bashrc` user additions live in
  managed blocks installed by `dotfiles-agent/install-aliases.sh`.
- Zsh stack: `compinit` → fzf key-bindings → `zsh-autosuggestions` →
  `zsh-syntax-highlighting` (last, it re-wraps every ZLE widget). No plugin
  manager. Platform branches handle brew vs Arch paths; nvm lazy-loads from its
  `default` alias (never sources `nvm.sh` at startup) and is guarded on `~/.nvm`.
- In zshrc, assign to the `path` array, never the `PATH` scalar: `typeset -U
  path` only enforces uniqueness on array assignment.
- `~/.zshrc.local` (untracked) is sourced last for machine secrets/overrides.
- After editing zshrc, verify: `zsh -n common/zshrc` then a clean interactive start.
- The common zshrc was reconstructed from this documented stack; reconcile it
  against the live Mac `~/.zshrc` during the Mac deploy session (backlog).

## Pi

- **macOS:** `PI_CODING_AGENT_DIR=~/.config/pi` (set in zshrc); that path is a
  symlink to the repo's `common/pi/`, fully git-backed.
- **Linux:** `~/.pi/agent` stays the live agent dir; `dot deploy` links the
  repo-owned pieces (AGENTS.md, agents/, extensions/{subagent,question,
  skill-tool,permissions,notify-desktop}, themes/{hackerman,matrix}, skills).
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

## dotfiles-agent

`dotfiles-agent/` builds the image and the `agent-*` aliases. Two things that
bite:

- Containers are per directory and disposable; durable state is in volumes, so
  recreating one is cheap. Changing ports or `AGENT_DOCKER_ARGS` *recreates* it,
  killing whatever runs inside — set them before spawning.
- `agent-skills/` is re-synced into the container on every launch, so a new
  skill needs no rebuild — but a skill added to the **Dockerfile** list does,
  and the launch overlay cannot add it.

The Dockerfile COPYs `common/pi/` and `common/nvim/` (post-restructure paths).
Full detail: `dotfiles-agent/README.md`.

## Branches

- `main` — stable dotfiles
- `feature/omarchy-merge` — the Omarchy sync merge (layers, dot, theme snapshot)
- `feature/lazyvim` — Neovim/LazyVim migration
