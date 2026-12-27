# Deferred backlog

Items intentionally postponed during the omarchy merge. Each has a trigger
that makes it actionable.

- **Remove compat symlinks** (`alacritty`, `cliamp`, `nvim`, `pi`, `tmux`,
  `Brewfile` at the repo root). Trigger: Mac re-deployed with `bin/dot deploy`
  and its live links point at `common/`/`macos/` paths. Until then the compat
  links keep old Mac symlinks resolving.
- **Mac deploy session**. Trigger: next live session on a MacBook. Run
  `bin/dot deploy` there, verify tmux/nvim/alacritty/pi, install
  JetBrainsMono Nerd Font (Brewfile cask), compare `common/zshrc` against the
  real Mac `~/.zshrc` and reconcile differences (the Mac config is not fully
  satisfactory to the user; the common one is built from the documented
  stack).
- **zshrc reconciliation on Mac**. Trigger: Mac deploy session. The common
  zshrc was reconstructed from AGENTS.md documentation, not from the live Mac
  file; diff and merge the user's real tweaks.
- **Legacy theme cleanup** (`common/pi/themes/hackerman.json`, `matrix.json`,
  `common/alacritty/themes/*`, nvim hackerman colorscheme). Trigger: theme
  snapshot proven stable on both platforms. The handmade hackerman is no
  longer the active theme; files kept as fallback until then.
- **Multi-theme switching**. Trigger: user wants more than one synced theme.
  Today `theme/active/` is the single snapshot; the structure allows
  `theme/<slug>/` folders plus an active pointer and a `dot theme set` that
  works on both platforms.
- **btop color_theme on Mac**. Trigger: Mac deploy. The theme file is linked
  as `themes/current.theme` (matches `color_theme = "current"` in btop.conf);
  verify it renders.
- **Dangling Mac tmux heading.sh link**. Trigger: Mac deploy. The repo dropped
  `heading.sh`; the old Mac live link `~/.config/tmux/heading.sh` will dangle
  after pull — remove it during the Mac deploy session.
- **Generalize menu LAN IP**. Done pre-push: InvokeAI menu entry switched from
  LAN IP to localhost. If other machines need the LAN address, make it a
  host-specific overlay.
- **Third-party plugin reinstall manifest verification**. Trigger: new Linux
  machine bootstrap. `omarchy/plugins.manifest` lists git URLs; confirm
  `dot deploy` clones them correctly on a fresh machine.
