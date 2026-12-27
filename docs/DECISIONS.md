# Decisions

Recorded during the omarchy merge design (grilling rounds 1–3). These are
settled; revisit only with a new decision, not by accident.

## Machine-local (never synced)

- `~/.config/hypr/monitors.lua` — display names/layouts are per-machine;
  cannot be reused on Mac, and there is only one Linux machine so far.
- `~/.config/hypr/input.lua` keyboard layouts — same reasoning; kept
  machine-local until a second Linux machine exists.
- pi `settings.json` bulk — machine-local; only the retry policy and the pi
  theme name are injected from `common/pi/settings.partial.json`.
- Secrets and runtime: pi `auth.json`, `models.json`, `mcp.json`, sessions,
  memory, npm; `~/.local/state/omarchy/` generated state; backgrounds.
- Third-party Omarchy plugin code — git clones, reinstalled from
  `omarchy/plugins.manifest`; only `nickol.*` plugins are vendored.
- `~/.bashrc` whole file — Omarchy owns its structure; user additions live in
  managed blocks installed by script.
- `~/.config/omarchy/hooks/post-update.d/{install-voxtype,setup-fingerprint,setup-agent}.hook`
  — reinstalled by their own installers; not synced unless proven user-authored.

## Platform choices

- **tmux prefix `Ctrl-A` everywhere.** Omarchy's `Ctrl-Space` is taken by
  keyboard-layout switching on the user's machines. Everything else in the
  tmux config (theme-aware statusline, PREFIX/COPY/ZOOM indicators, functional
  settings) is taken from Omarchy; the repo's `heading.sh` git segment is
  dropped.
- **Font: JetBrainsMono Nerd Font, size 14, on both platforms.** Family and
  size live in the common alacritty config; `omarchy font set` writes through
  the symlink (`sed --follow-symlinks`), so font changes propagate via git.
- **zsh in all terminals on both platforms**, launched by alacritty into
  tmux. System login shell on Linux stays bash (no chsh) so Omarchy's bash
  integration is untouched.
- **Theme authority is Linux.** The Omarchy engine generates the snapshot;
  macOS consumes it. Manual snapshot edits are applied back to Linux state by
  `dot theme apply`. The handmade hackerman theme is retired from active use.
- **Restructure into layers** (`common/`, `macos/`, `omarchy/`) with temporary
  root compat symlinks; removal deferred (see BACKLOG.md).
- **Custom `bin/dot`** over chezmoi/stow: the post-update hook contract
  (`dot deploy`/`dot status`) already existed, the file count is small, and
  capture-after-atomic-write semantics are native to the manifest design.

## Public repo hygiene

The repo is public. `shell.json` was scanned and holds no credentials (the
hass plugin keeps its own credential store). Secrets are gitignored and
machine-local. Git user name/email in `common/git/config` are already public
via commit metadata.
