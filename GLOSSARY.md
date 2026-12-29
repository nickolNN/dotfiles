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
- **Host bootstrap** — the minimal host surface: bash + docker and the
  dispatcher verbs, nothing else (no fzf, no node). No-args on the host opens
  a control panel (below): `energiya` for the current folder, `buran` as a
  dotfiles launcher; `-h` prints help. The fzf panels live inside the
  container; buran logic is inside-only and dotfiles-only.
- **Control panel (панель управления, host)** — the zero-dependency bash
  panels opened by no-args dispatchers on the host, sharing one engine
  (`energ/bin/host-panel.sh`, `energiya_host_panel FOLDER MODE`): a read loop
  + ANSI printf, no fzf/node/tput. `energiya` targets the CURRENT folder;
  `buran` is a launcher for the DOTFILES container, cwd-independent (repo
  root = `buran/..`). HARD-SEPARATED: two distinct menus
  (`energiya_dispatch` / `buran_dispatch`) that never mix action sets —
  the `energiya` panel holds CONTAINER ops only (raise energi, enter the
  container console, forward a port, stop the container, status); the `buran`
  panel holds FLIGHT ops only (orbit / restart / land / telemetry / analog /
  the in-container flight panel). Linked hierarchically: e) buran → its
  energiya panel (always), b) energiya → buran (only when the folder has
  buran). Вертикальное меню (один пункт на строку, подсветка reverse video):
  стрелки ↑/↓ + Enter (bash ≥ 4) или номер/буква сразу (bash 3.2 — fallback
  на ввод строкой); q — полный выход из всей панели с любой глубины
  (`exit 0`), без возврата в родительскую. Mirrors the separated inside panels
  (environment overview vs flight control). Orchestrates docker only — every
  buran verb is `docker exec`'d inside the container; host `buran <verb>`
  likewise execs inside (`dock` opens the console), buran logic never runs on
  the host.
- **Panel (панель)** — the interactive fzf surface a dispatcher opens with no
  args **inside the container**: a live status header plus a list of actions.
  Two panels, different scope and purpose: `energiya`'s is the environment
  panel (панель окружения) — container OVERVIEW (listening ports, buran
  services, tmux/pi sessions) plus entry links, in any energi container even
  without buran; `buran`'s is the flight panel — service CONTROL
  (orbit/restart/land/telemetry/analog/dock), dotfiles-only: the buran
  apparatus runs only in the dotfiles repo container, never elsewhere; on
  the host `buran` is only a launcher (control panel + `docker exec` inside).
- **Orbit (взлёт)** — bring a flight up inside the container: start the
  services (backend + frontend) and wait for readiness; the container itself
  is already up.
- **Restart** — перезапуск в полёте: restart the services while the container
  stays up.
- **Land (посадка)** — end a flight: stop the services inside the container.
  Stopping/removing the container itself is host-side `energiya` work, not
  buran's.
- **Telemetry** — service status inside the container (ports, supervisor, log
  paths); `-f` tails the logs.
- **Dock (вход)** — entry for development: `buran dock` inside the container
  execs the pi agent; host `buran dock` opens the dotfiles container console
  (`bash -l`); `energiya dock` on the host opens a shell (or any command) in
  the folder's container.
- **Analog** — a test flight (BTS-002): an end-to-end run against a live task.
