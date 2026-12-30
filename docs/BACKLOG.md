# Deferred backlog

Items intentionally postponed during the omarchy merge. Each has a trigger
that makes it actionable.

- **Mac deploy session**. Trigger: next live session on a MacBook. Run
  `docs/HANDOFF-MAC.md` (full runbook, gotchas, verification checklist).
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
- **Generalize menu LAN IP**. Done pre-push: InvokeAI menu entry switched from
  LAN IP to localhost. If other machines need the LAN address, make it a
  host-specific overlay.
- **tpm removal is temporary**. Trigger: user wants plugin management back.
  tpm/tmux-sensible were removed (Brewfile dep dropped, defaults inlined into
  `common/tmux/bindings.conf`) because the Omarchy theme-aware look without them
  is better and FPS improved. To restore: re-add `brew "tpm"`, put the tpm run
  line + `@plugin` declarations in `macos/tmux.conf` (platform-specific), keep
  bindings/look shared.
- **Third-party plugin reinstall manifest verification**. Trigger: new Linux
  machine bootstrap. `omarchy/plugins.manifest` lists git URLs; confirm
  `dot deploy` clones them correctly on a fresh machine.
- **Move the shared core inside `buran/`** (`common/`, `agent-skills/`,
  AGENTS.md). Trigger: explicit user signal — then a launch can mount
  `buran/` alone. Today they stay at the dotfiles repo root, so launching
  from the repo root mounts the root.
- **TUI: host published/forwards overview** («информативное состояние
  пробросов портов»: published `-p` + `channel` forwards + host-порты), not a
  lazydocker clone. The inside environment panel already shows LISTEN ports
  (from `/proc`); the host-side published/forward overview is deferred. The
  host now has a pure-zsh TUI (`zsh-menu.zsh`, no fzf — host deps docker+zsh),
  so a host overview can reuse that selector. Trigger: user signal.

## Done

- **Rename to energiya + buran** (2026-12-28) — landed: folders `energ/` +
  `buran/`; dispatchers `energiya <verb>` and `buran <verb>` with shared
  `energ/bin/lib.sh`; `energ/install-cli.sh` symlinks `energiya` into
  `~/.local/bin`; hard-cut identifiers (`BURAN_*`, `@buran/*`, `buran.db`,
  `/buran/api/v1`, `.buran/`, `buran-<id>`); skill `buran-ops`; docs,
  manifests and AGENTS.md synced; verified by grep across owned paths plus
  repo typecheck / lint / related tests.

- **Remove compat symlinks** — repo moved from `~/.config` to `~/dotfiles`;
  every live link points straight at `common/`/`macos/`/`theme/` paths, root
  compat symlinks deleted (`git rm`).
- **Dangling Mac tmux heading.sh link** — `~/.config/tmux` is now a real
  directory with only the manifest-linked `tmux.conf`; no heading.sh.
- **zshrc reconciliation on Mac** — `common/zshrc` adopted from the live Mac
  config (`~/.zshrc.bak.1798389180`), Linux platform branches kept. The
  alias block moved to `~/.zshrc.local` (later retired by
  `energ/install-cli.sh`); the YADRO key stays in pi's gitignored `models.json`
  (no shell env export). Verified: `zsh -n` + clean interactive start
  (0.22 s, plugins and completions loaded).
