# Handoff — Mac deploy session

Structured handoff for the agent running on the user's MacBook. Do not import
prior transcripts; this document plus the authoritative docs below carry the
full context. Read `AGENTS.md`, `docs/DECISIONS.md`, `GLOSSARY.md`, and
`docs/BACKLOG.md` before acting.

## Mission

Complete the macOS side of the Omarchy merge. The Linux side is done, deployed,
and verified (0 drift). The repo branch `feature/omarchy-merge` (commit
`544eb10` + handoff) holds the merged, layered dotfiles. Your job: pull, deploy
on the Mac, reconcile the reconstructed zshrc against the real Mac config,
verify, and close the Mac-triggered backlog items. The user opens the PR
themselves — do NOT create a PR.

## Deliverable state (what already exists)

- Layers: `common/` (shared terminal core), `macos/` (Brewfile, alacritty
  overlay), `omarchy/` (Linux-only), `theme/active/` (matte-black snapshot).
- `bin/dot` — manifest-driven deploy/status/adopt/theme capture|apply.
- `manifests/macos.tsv` — the Mac manifest (already written, reviewed).
- Root compat symlinks are REMOVED: the repo moved from `~/.config` to
  `~/dotfiles`, so every live link points straight at a layer path.
- Theme authority is Linux. `theme/active/` is the generated snapshot; the Mac
  consumes it. The handmade hackerman is retired from active use.
- pi: only `retry` + `theme` are synced (injected from
  `common/pi/settings.partial.json`); everything else machine-local.
- Font: JetBrainsMono Nerd Font, size 14, both platforms. Brewfile cask added.
- tmux: macOS bindings (C-h/j/k/l panes, `"`/`%` splits, prefix `Ctrl-A`) +
  Omarchy theme-aware look, shared via `common/tmux/{bindings,look}.conf`;
  platform entry `macos/tmux.conf`. tpm removed; `heading.sh` deleted.
- alacritty: common base + `platform.toml` overlay (imports replace arrays
  wholesale, so keyboard/window keys live in the overlay).
- nvim: LazyVim union; Omarchy plugins conditional on `$OMARCHY_PATH`;
  colorscheme owned by the theme snapshot.
- zsh: `common/zshrc` adopted from the live Mac config (the user's reference
  setup — reconciliation DONE). `energiya` is symlinked into `~/.local/bin` by
  `energ/install-cli.sh`; provider keys stay in pi's gitignored `models.json`.
  zsh stack installed on Linux; Mac already has it via brew.

## Mac deploy runbook

Execute in order. Backups are automatic (`<path>.bak.<epoch>`).

1. `cd ~/dotfiles && git fetch && git checkout feature/omarchy-merge && git pull`.
2. Inspect the Mac's CURRENT live links before deploy:
   `ls -la ~/.config/{tmux,nvim,alacritty,cliamp} ~/.config/pi ~/.zshrc
   ~/.gitconfig ~/.config/git/config 2>/dev/null`.
   Note where the Mac's real git config lives (`~/.gitconfig` vs
   `~/.config/git/config`) — see gotcha G3.
3. `brew bundle --file macos/Brewfile` (installs JetBrainsMono Nerd Font cask;
   zsh plugins already present).
4. `bin/dot deploy` — applies `manifests/macos.tsv`. Expect: live dirs/files
   backed up, then linked to `common/`/`macos/`/`theme/active/`. The pi inject
   writes `common/pi/settings.json` (see gotcha G1).
5. `bin/dot status` — expect 0 drift. Investigate any DRIFT/MISSING.
6. zshrc reconciliation — DONE. `common/zshrc` adopts the live Mac config from
   `~/.zshrc.bak.1798389180` (the user likes it; it is the reference setup),
   with Linux platform branches kept. The YADRO key lives only in pi's
   gitignored `models.json` (no shell export); `energ/install-cli.sh` symlinks
   `energiya` into `~/.local/bin` and removes the legacy alias block from
   `~/.zshrc.local` (never through the `~/.zshrc` symlink into the repo).
   Verified:
   `zsh -n` + clean interactive start (0.22 s, plugins and completions loaded).
7. heading.sh — DONE: `~/.config/tmux` is a real directory with only the
   manifest-linked `tmux.conf`.
8. Verify each app (checklist below). Reload tmux: `tmux source-file
   ~/.config/tmux/tmux.conf`. New alacritty windows launch zsh→tmux.
9. Close Mac-triggered backlog items in `docs/BACKLOG.md` (mark done / move to
   a "Done" note): Mac deploy session, zshrc reconciliation, dangling heading.sh,
   btop color_theme verification. Compat-symlink removal becomes actionable now
   (gotcha G4) — do it if all Mac links point at layer paths.
10. Commit reconciled zshrc + any Mac fixes + backlog updates + the pi settings
    inject diff (G1). Push to `feature/omarchy-merge`. Do NOT open a PR.
11. Report to the user (Russian, concise): what deployed, zshrc reconciliation
    outcome, verification results, anything needing their decision.

## Mac-specific gotchas

- **G1 — pi settings.json is repo-tracked on Mac.** Unlike Linux (where
  `~/.pi/agent/settings.json` is machine-local), the Mac's
  `PI_CODING_AGENT_DIR=~/.config/pi` points INTO the repo (`common/pi/`). So
  `common/pi/settings.json` is the Mac's live settings AND a tracked file. The
  deploy inject (theme hackerman→omarchy-system, retry) shows as a git diff —
  expected; commit it. The bulk keys remain Mac-specific but live in the repo
  (this is the existing fully-git-backed Mac pi design). Linux ignores this file
  (machine-local there), so no cross-contamination.
- **G2 — zshrc reconciliation source is the backup (DONE).** The original Mac
  zshrc lives at `~/.zshrc.bak.1798389180`; `common/zshrc` adopts it with
  Mac/Linux platform branches. Machine-local overrides live in
  `~/.zshrc.local` (untracked, sourced last); `energ/install-cli.sh` removes
  the retired alias block and symlinks `energiya`; the YADRO key lives in pi's
  gitignored `models.json`. The Docker Desktop marker
  block is generalized to `$HOME`
  so Docker Desktop does not re-append through the symlink into the repo.
- **G3 — git config path.** The manifest links `~/.config/git/config`. If the
  Mac reads `~/.gitconfig` instead, either move/merge its content into
  `common/git/config` or add `[include] path = ~/.config/git/config` to
  `~/.gitconfig`. The credential helper is now portable (`!gh auth
  git-credential`, PATH-resolved) — verify `gh auth status` works on the Mac.
- **G4 — compat symlinks removal (DONE).** The repo moved to `~/dotfiles`;
  root compat symlinks (`alacritty`, `cliamp`, `nvim`, `pi`, `tmux`, `Brewfile`)
  deleted via `git rm`. Every Mac live link resolves to a layer path.
- **G5 — theme artifacts land inside the repo.** Because `.config/nvim` and
  `.config/pi` are dir symlinks into the repo, the Mac theme links
  (`common/nvim/lua/plugins/omarchy-theme.lua`,
  `common/pi/themes/omarchy-system.json`) are created inside the repo. Both are
  gitignored — do not commit them. `theme/active/` itself IS tracked.
- **G6 — nvim first launch.** The deploy backs up the Mac's live nvim dir; the
  repo nvim has no `lazy-lock.json` (gitignored). First `nvim` launch clones
  plugins (network). Colorscheme comes from the snapshot spec
  (`omarchy-theme.lua`); legacy `colorscheme.lua` is a guarded fallback.
- **G7 — alacritty import precedence.** Imports load in order; the importing
  file loads last and wins; arrays are REPLACED, not merged. The common base
  owns font/terminal/env/shell; the Mac overlay owns ALL keyboard/window/mouse
  keys + the theme color import. Do not move bindings into the base. Verify
  with `python3 -c "import tomllib; ..."` on base + overlay + snapshot.
- **G8 — cliamp.** `common/cliamp/config.toml` was captured from the LINUX live
  config (speed/EQ/visualizer/radio customizations). The Mac's old cliamp config
  is backed up; verify the Linux-derived config is acceptable on the Mac or
  reconcile.
- **G9 — repo must not live inside `~/.config`.** When the repo WAS `~/.config`,
  manifest file links like `.config/tmux/tmux.conf` resolved onto the repo file
  itself: `apply_link` backed up the repo file and left a self-referential
  symlink (Alacritty fell back to a plain shell, no tmux). Fixed by moving the
  repo to `~/dotfiles` + a self-link guard in `apply_link`. Related:
  `energ/host-notify/install.sh` now bootout+bootstraps the LaunchAgent
  (kickstart alone kept the old plist path in launchd's memory); re-run it and
  `energ/install-cli.sh` after any repo move.

## Verification checklist

- `bin/dot status` → 0 drift.
- tmux: `tmux show-options -g prefix` → `C-a`; pane nav C-h/j/k/l; statusline
  is theme-aware (named colors), no heading.sh segment; no tpm.
- alacritty: base + `platform.toml` + `themes/omarchy-system.toml` parse
  (tomllib); font JetBrainsMono Nerd Font 14; new window launches zsh→tmux.
- nvim: launches, colorscheme matches the snapshot (matte-black), pi-integration
  keymaps present, no Omarchy-only plugins active (no `$OMARCHY_PATH` on Mac).
- pi: `jq '{retry,theme}' ~/.config/pi/settings.json` → retry policy +
  `omarchy-system`; theme file linked; pi starts.
- zsh: `zsh -n common/zshrc`; clean interactive start; plugins load (fzf ^R,
  autosuggestions, syntax-highlighting last); `PI_CODING_AGENT_DIR` set on Mac.
- git: `gh auth status` OK; credential helper portable; `git config user.name`
  resolves.
- btop: `color_theme = "current"`, `themes/current.theme` linked, renders.
- starship/lazygit: load without error.

## Settled decisions — do NOT re-litigate

Full list in `docs/DECISIONS.md`. Key ones:
- tmux prefix `Ctrl-A` everywhere (Ctrl-Space is taken by layout switching).
- Font JetBrainsMono Nerd Font 14 shared; `omarchy font set` propagates via git.
- zsh in all terminals, no chsh on Linux; bash integration untouched.
- Theme authority Linux; snapshot travels via git; manual snapshot edits applied
  back by `dot theme apply`. Handmade hackerman retired.
- Machine-local: monitors.lua, input.lua layouts, pi settings bulk (except
  retry+theme), secrets, sessions, omarchy state, backgrounds, third-party
  plugin code, ~/.bashrc whole file.
- Custom `bin/dot` over chezmoi/stow (hook contract existed, capture semantics
  native).

## Eliminated options (one-line reasons)

- chezmoi/stow — hook already expects `dot deploy/status`; capture-after-atomic-
  write is native to the manifest design; ~30 files don't justify a new tool.
- Additive layout (no restructure) — user chose restructure into layers; compat
  symlinks bridge the Mac transition.
- Port handmade hackerman to colors.toml — user doesn't want it; Omarchy engine
  is the theme source, snapshot propagates.
- Renderer for Mac theme files — unnecessary; Omarchy's generated artifacts are
  portable as-is (alacritty.toml/pi.json/neovim.lua/btop.theme).
- Sync monitors/input layouts — per-machine, no second Linux machine, no Mac
  reuse.
- Link whole pi settings.json — pi writes it at runtime + theme/model differ per
  platform; inject only retry+theme.
- Ctrl-Space tmux prefix — conflicts with keyboard-layout switching.
- Per-platform font size — user wants identical kегль (14) everywhere.

## User preferences / constraints

- Lives in the terminal; wants ONE identical console experience across all
  devices (zsh + tmux + nvim + theme).
- The Mac zsh config is the reference setup — the user likes it; adopted as
  `common/zshrc` (supersedes the earlier "not fully satisfactory" note).
- Russian for human-facing reports/chat; English for all code/comments/agent
  docs. Repo is PUBLIC — never commit secrets.
- User opens PRs themselves; agent pushes branches only.
- Delegate noisy mechanical work to subagents; keep main context lean.
- Verify once per edit batch; don't re-run clean suites.

## Benchmark

New options are measured against: the Linux deploy (0 drift, theme-aware tmux,
snapshot-driven colors, injected pi retry/theme) and the user's stated goal of
an identical cross-device terminal. The Mac result should match the Linux
experience modulo platform-specific overlays.
