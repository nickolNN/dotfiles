# Glossary

Canonical vocabulary for the dotfiles sync domain. Definitions are conceptual;
implementation lives in `bin/dot`, `manifests/`, and `docs/`.

- **Managed file** — a live config file listed in a platform manifest. The repo
  holds its content; the live path is a link (or a generated copy) pointing at
  the repo. Editing the live path edits the repo.
- **Layer** — a platform scope of the repo: `common/` (both platforms),
  `macos/`, `omarchy/` (Linux only). A file belongs to exactly one layer;
  platform differences live in separate files, not in shared ones.
- **Adopt** — take a previously unmanaged live file into the repo: content
  moves to a repo path, the live path becomes a link, the manifest gains an
  entry. One-time onboarding of a config.
- **Capture** — re-absorb the content of an already-managed file whose live
  link was replaced by a regular file (an Omarchy CLI writes atomically via
  mktemp+mv). Content flows live → repo; the link is restored. Unlike adopt,
  the manifest entry already exists.
- **Drift** — any divergence between the manifest's promise and reality: a
  link replaced or missing, a copy out of date, an injection pending, or the
  theme snapshot differing from live state. `dot status` reports drift.
- **Theme source** — the input of the Omarchy theme engine: a theme folder
  with `colors.toml` (and optional per-app overrides). Custom theme sources
  live in `omarchy/themes/` and are synced.
- **Theme snapshot** — the per-app artifacts the Omarchy engine generates
  from the active theme (alacritty.toml, pi.json, neovim.lua, btop.theme,
  colors.toml, theme.name). Stored in `theme/active/`, synced via git, and
  consumed by macOS. The snapshot is what travels between machines; the
  engine that produces it runs only on Linux.
- **Theme authority** — the machine allowed to switch the active theme:
  Linux (Omarchy). A theme switch there is captured into the snapshot and
  propagates to macOS on pull+deploy. Manual edits inside the snapshot are
  applied back to Linux state by script (`dot theme apply`).
- **Settings injection** — merging a small shared JSON partial (retry policy,
  pi theme name) into a machine-local settings file at deploy time. The rest
  of the file stays machine-local and is never synced; runtime writes by the
  application are preserved.
- **Machine-local** — deliberately unmanaged: secrets, runtime state,
  hardware-specific config (monitors, keyboard layouts), and the bulk of
  application settings. Listed in `docs/DECISIONS.md`.
- **Compat symlink** — a temporary repo-root link from an old path to its
  relocated layer path, keeping pre-restructure Mac links alive. Removal is
  deferred backlog (`docs/BACKLOG.md`).
