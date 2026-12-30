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
- `~/.zshrc.local` — machine-local overrides; `energ/install-cli.sh` symlinks
  both `energiya` and `buran` into `~/.local/bin` (host and inside) and removes
  the retired legacy alias block on
  first run, never through the `~/.zshrc` symlink into the tracked repo file.
  Provider API keys (YADRO) live in pi's gitignored `models.json`, not in
  shell env.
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
- **`common/zshrc` adopts the live Mac config** — the user's reference setup,
  which he likes. Supersedes the earlier reconstruction from docs; Linux
  platform branches are kept.
- **Theme authority is Linux.** The Omarchy engine generates the snapshot;
  macOS consumes it. Manual snapshot edits are applied back to Linux state by
  `dot theme apply`. The handmade hackerman theme is retired from active use.
- **Repo lives at `~/dotfiles` on both platforms; `~/.config` holds only live
  links/state.** A repo inside `~/.config` makes manifest file links resolve
  onto the repo files themselves (self-referential symlinks destroyed tmux /
  alacritty / cliamp configs on the Mac). `apply_link` now skips and reports
  such paths instead of linking them.
- **Restructure into layers** (`common/`, `macos/`, `omarchy/`); root compat
  symlinks removed after the Mac re-deploy.
- **Custom `bin/dot`** over chezmoi/stow: the post-update hook contract
  (`dot deploy`/`dot status`) already existed, the file count is small, and
  capture-after-atomic-write semantics are native to the manifest design.

## Terminal separation (macOS vs Omarchy)

Revised after the merge: a shared tmux session attached by every Alacritty
window mirrors all windows and breaks Hyprland tiling. So:

- **Alacritty autostart differs**: macOS attaches tmux (`tmux attach || tmux`);
  Linux runs plain zsh (Hyprland is the multiplexer; tmux manual). The `shell`
  key lives in the platform overlay.
- **tmux bindings are the macOS set everywhere** (C-h/j/k/l panes, `"`/`%`
  splits, c new-window, prefix C-a) — the Omarchy bindings were unfamiliar and
  broke muscle memory. **The Omarchy look is kept maximally** (theme-aware
  statusline, named colors, COPY/PREFIX/ZOOM): the user prefers it over the old
  hackerman/tpm look and FPS improved.
- **Structure**: `common/tmux/{bindings,look}.conf` shared; `macos/tmux.conf` /
  `omarchy/tmux.conf` are platform entry points sourcing them.
- **tpm/tmux-sensible removed** (Brewfile dep dropped, defaults inlined);
  restoring is a deferred option (`docs/BACKLOG.md`). `default-terminal` is
  `tmux-256color` on both.
- **Alacritty default window grid**: macOS 150×50; Omarchy 120×36
  (`[window.dimensions]` per platform overlay) — a comfortable default for
  tiled windows. Font 14 is kept on Linux (the user prefers it).
- **btop float size**: btop needs ≥ 80×24 cells (cpu/mem/net/proc). It floats
  over the tiling via Omarchy's `floating-window` tag (875×600 px = 75×23 at
  font 14 → "Terminal size too small"); alacritty dimensions do not apply
  because Hyprland forces the float size. Fix: a dedicated `btop-float` tag
  sized 1100×760 (~95×29 cells) in `omarchy/hypr/looknfeel.lua`. Tag size rules
  override class size rules, and a later tag rule wins over an earlier one, so
  this targets btop only — other floating windows keep 875×600 (verified).

## Host terminal UI (docker + zsh)

The host layer keeps only two dependencies — docker and zsh. The host panel
(`energiya`/`buran` no-args) renders its menu through a pure-zsh selector
(`energ/bin/zsh-menu.zsh`: cyan theme matching the starship look, arrow keys,
direct number/letter keys, type-to-filter), while bash `panel_loop` owns
orchestration and dispatches the returned key. The frozen MENU_KEYS /
MENU_LABELS / dispatch contract is unchanged; a bash-menu fallback covers a
host without zsh. fzf and every other tool stay inside the container, where
`panel.sh` keeps the fzf `panel_run` engine. The zsh prompt itself is starship
(`common/starship.toml`), initialized in `common/zshrc` — without that init zsh
showed the stock `nick@omarchy %`.

## Public repo hygiene

The repo is public. `shell.json` was scanned and holds no credentials (the
hass plugin keeps its own credential store). Secrets are gitignored and
machine-local. Git user name/email in `common/git/config` are already public
via commit metadata.

## Naming: energiya + buran (executed 2026-12-28)

Settled in two grilling rounds (2026-12-28) and executed the same day; former
names cited below are kept only as the rename mapping.

- **Names.** Container image `dotfiles-agent` → `energiya`; project
  `issue-resolver` → `buran`. Real pairing: the Energia rocket launched the
  Buran orbiter. Expendable rocket = the disposable per-directory container;
  reusable orbiter = the pipeline code that outlives any container; Buran's
  orbital flight was fully unmanned = the autonomous pipeline. Slogan:
  «Полёт без экипажа».
- **CLI form.** Two bash dispatchers, `energiya <verb>` and `buran <verb>`
  (thin case wrappers over the scripts); the former `agent-*` alias block is
  retired.
  Themed verbs only, no familiar synonyms.
- **Carrier verbs / scripts** (`energ/bin/`): `launch` (launch.sh),
  `dock` (dock.sh), `channel` (channel.sh), `abort` (abort.sh),
  `assemble` (assemble.sh), `preflight` (preflight.sh), `callsign`
  (callsign.sh). New `lib.sh` holds the reconcile block (ports /
  network / docker_args / node_modules) duplicated between launch and dock.
- **Orbiter verbs / scripts** (`buran/bin/`): `orbit` (orbit.sh),
  `land` (land.sh), `telemetry` (telemetry.sh; `-f` tails the logs),
  `restart` (restart.sh — the one pragmatic exception).
  `analog` (analog.mjs, renamed from the former smoke runner; BTS-002 test
  flights). `embed-screenshots.mjs`, `guards/`, `pw-browsers.sh`,
  `skill-usage.mjs` stay as they are.
- **Install.** `energ/install-cli.sh` (replaces the former alias installer):
  idempotent symlinks of `energiya` and `buran` into `~/.local/bin` (already on
  PATH via `common/zshrc`), on the host and inside; removes the old managed
  alias block on first run. `--help` carries human-readable verb descriptions
  and the slogan.
- **Identifiers — hard cut, no compat layer.** Folders `energ/`, `buran/`;
  env `IR_*` → `BURAN_*`, `ISSUE_RESOLVER_*` → `BURAN_*` (modes
  `BURAN_LOCAL=1` dev / `BURAN_REAL=1` docker; `SMOKE_*` stays);
  npm `@issue-resolver/*` → `@buran/*`; DB `issue-resolver.db` → `buran.db`
  (one-shot rename at startup); API `/issue-resolver/api/v1` →
  `/buran/api/v1` (frontend base and smoke in sync); `.issue-resolver/`
  workspace root → `.buran/`; worker containers `issue-resolver-<issueId>`
  → `buran-<issueId>` (`containerNameFor`); compose `container_name` and
  `PI_NOTIFY_LABEL` → `energiya`.
- **Fleet reserved.** `burya`, `baykal`, `vyuga` (real names of unbuilt
  sister orbiters) are reserved for future parallel worker slots; not
  assigned now.
- **Scope boundaries.** `dot` and the repo name `dotfiles` unchanged.
  Skill `issue-resolver-ops` → `buran-ops`; mentions in refine /
  task-manager / devops-recipes and all docs updated in the same change.
  MEMORY.md lessons keep old names as history; new entries use the new ones.

## Flight interface: panels + environment-aware buran (2026-12-28) — partly superseded

Agreed with the user the same day as the rename; extends the two dispatchers
from "Naming: energiya + buran" above with an interactive layer.
**The host-side design below is отменено (superseded 2026-12-28)** — the fzf
host panels and the host-side apparatus are reversed; the live contract is
«Flight interface corrected: host launcher panels + inside apparatus» below
(host control returns as zero-dependency bash launcher panels + `docker exec`,
never as buran logic on the host). Superseded bullets are kept as history and
marked **отменено**. The naming legend (energiya = carrier rocket, buran =
orbiter) is unchanged.

- **One panel engine.** `energ/bin/panel-lib.sh` exposes
  `panel_run TITLE HEADER_CMD ACTIONS` (fzf loop: live header, label→command
  pairs). Both panels are thin callers; no second implementation. The engine
  contract is frozen — still in force, inside the container only.
- **отменено — Two entries.** `energiya` no-args → folder-scoped panel
  (container of `$PWD` via `callsign`, ports, forwards; actions launch / dock /
  channel up/down/scoped-stop / assemble / abort / all-containers / exit; the
  «все контейнеры» view picks any energiya container by mount folder).
  `buran` no-args → global flight panel (host: container + services layers;
  inside: services + log tail; actions orbit / restart / land / telemetry -f
  / analog / dock / exit). → The fzf panels are in-container only; on the host
  both dispatchers open zero-dependency bash control panels (final contract
  below).
- **отменено — Flight lifecycle.** `orbit` = взлёт (container up + services
  up; host auto-launch mounts the dotfiles repo root when no container
  exists). `restart` = перезапуск в полёте (services inside; container stays).
  `land` = посадка (host: stop + remove the container and its forwards;
  inside: stop services + hint that full landing is host-side). `telemetry`
  spans both layers; `analog` execs inside. → Every buran verb is
  in-container; the container layer belongs to host-side `energiya`.
- **отменено — Environment-aware buran.** Inside a container (`/.dockerenv`)
  it runs locally; on the host it controls its energiya container via
  `docker exec`. Host control is intended — no refusal outside a container.
  → Buran logic is inside-only; on the host `buran` is a launcher (control
  panel + `docker exec` inside), never the apparatus (final contract below).
- **Russian help.** Every verb has `-h`; both dispatchers support
  `help <verb>`.
- **energiya verb grouping.** Folder verbs (`launch`, `dock`, `channel`,
  `callsign`; default `$PWD`) vs general verbs (`assemble`, `abort`,
  `preflight`).
- **Mount default.** Shared texts/skills (`common/`, `agent-skills/`,
  AGENTS.md) stay at the repo root for now, so a launch from the repo root
  mounts the root; moving them inside `buran/` is deferred
  (`docs/BACKLOG.md`). The host auto-launch trigger is отменено.
- **`buran dock` — вход для разработки.** Inside the container: launches the
  pi agent (`exec pi`). The отменено host variant (shell with pi started
  manually, panel action on both sides) is superseded: the final contract
  restores host `buran dock` as an interactive console
  (`docker exec -it … bash -l`). Inline in the dispatcher — no `dock.sh`.
- **`energiya launch --no-pi`.** Container + skills overlay up, pi **not**
  started, control returns. **отменено:** the host `buran orbit` auto-launch
  calling `launch.sh --no-pi`. The flag stays for scripted takeoff; services
  are started by `buran orbit` inside.
- **TUI philosophy (user's words).** The TUI is a light control panel
  (start/restart/status) plus a fast entry into the interactive dev terminal;
  heavy interactive development (the pi agent) stays in the terminal and is
  **not** dragged into the web UI (излишне).
- **отменено — One buran per system; energiya in any folder.** «Буран один на
  всю систему (глобальная команда), энергия — в любой папке; в чужой папке без
  бурана буран не запускается.» Host resolve matches energiya containers by
  mount ⊇ ROOT (source is `buran/` itself or an ancestor — the repo root);
  several running candidates → refusal, resolve the ambiguity. → Buran exists
  only inside an energiya container; energiya stays per-folder on the host.

## Flight interface corrected: host launcher panels + inside apparatus (2026-12-28)

Reverses the host-side design above, agreed with the user the same day, then
refined into the FINAL two-panel host model (supersedes the earlier «host
no-args = routine menu pinned to dotfiles» wording), and finally HARD-SEPARATED
(supersedes the «shared 5 generic + 4 gated buran actions in both panels»
wording — that was duplication, removed): the energiya panel holds container
ops, the buran panel flight ops, no mixing. The naming legend stands:
energiya = the carrier (disposable per-folder container), buran = the orbiter
(the pipeline that flies inside it).

- **Buran logic is inside-container-only.** The apparatus runs only inside an
  energiya container, in the dotfiles repo. On the host `buran` is a LAUNCHER
  (bash + docker): no-args opens the dotfiles control panel, verbs
  `docker exec` inside. `buran/bin/host.sh` stays gone — the launcher lives in
  the dispatcher (`host_buran`).
- **Host surface = minimal bootstrap.** Prerequisites: bash + docker only —
  no fzf, no node, no extra coreutils. `energiya <verb>` (`launch` / `dock` /
  `channel` / `abort` / `assemble` / `preflight` / `callsign`) is a plain host
  docker CLI for ANY folder; `-h` prints the Russian help. Inside the
  container the verbs refuse with a hint: the environment panel (`energiya`
  no-args) and `buran` are the in-container surfaces.
- **Two HARD-SEPARATED host control panels.** One shared engine,
  `energ/bin/host-panel.sh`: `energiya_host_panel FOLDER MODE`
  (MODE `energiya`/`buran`) routes to two separate dispatch functions —
  `energiya_dispatch` (CONTAINER ops, the carrier) and `buran_dispatch`
  (FLIGHT ops, the apparatus inside). Zero-dependency (a bash read loop +
  ANSI printf; no fzf/node/tput). Host `energiya` no-args → the panel for the
  CURRENT folder (`$PWD`); host `buran` no-args → the panel for the DOTFILES
  container, cwd-independent (repo root = `buran/..`). They do NOT mix action
  sets — the earlier «5 generic + 4 gated buran actions in both panels» was
  duplication, removed. This mirrors the inside panels, already separated
  (environment overview vs flight control).
  - **energiya panel = container ops only.** Header: container state +
    forwards count. 1 поднять энергию (`launch.sh --no-pi FOLDER`), 2 войти
    в консоль контейнера (`docker exec -it … bash -l`), 3 прокинуть порт
    (`channel.sh -f FOLDER up`, prompts `HOST:GUEST`), 4 остановить контейнер
    (`docker stop`), 5 статус контейнера (`docker ps -a --filter
    ancestor=energiya` + forwards). No flight actions. Link b) «пульт бурана
    (dotfiles)» ONLY when the folder has buran (`buran/bin` present) → the
    buran panel.
  - **buran panel = flight ops only.** Header: container state + buran
    telemetry (services). 1 orbit / 2 restart / 3 land / 4 telemetry /
    5 analog / 6 пульт бурана внутри (the flight panel) — each
    `docker exec`'d INSIDE; buran logic never runs on the host. No container
    ops (launch/stop/console/ports belong to energiya). Link e) «панель
    энергии (dotfiles)» ALWAYS → the energiya panel (the carrier). Flight ops
    require the container running; otherwise the hint «сначала подними
    энергию» + the e link.
  - **Hierarchical links + vertical menu:** buran → its energiya (e);
    energiya → buran when buran lives in that folder (b). Nested menu loops.
    The menu is VERTICAL (one item per line, ANSI reverse-video highlight):
    on bash ≥ 4 arrows ↑/↓ move the highlight and Enter executes it, a
    number/letter executes immediately, lone Esc quits; bash 3.2 gracefully
    falls back to line input (`CAN_ARROW` via `BASH_VERSINFO`). After an
    action the menu pauses for a keypress, then redraws with refreshed
    container state. q/Q EXITS the whole panel from any depth (`exit 0`) —
    supersedes the nested-return quit that unwound one level per q (the
    energiya↔buran ping-pong).
- **Host buran verbs = docker exec inside.** `orbit` / `land` / `telemetry` /
  `restart` / `analog` exec into the RUNNING dotfiles container (a hint to
  raise it when stopped); `dock` opens an interactive console (`bash -l`).
  The earlier host refusal is superseded by this launcher.
- **Portable host launcher.** No `realpath`, `sha256sum`, `mapfile` or
  `readlink -f` on the host path; `energ/bin/portable.sh` supplies
  `abspath_dir` / `hash256` / `hash8` so a bare host (macOS bash 3.2 included)
  works with docker alone.
- **`energiya launch`** builds/starts the folder's container and enters it
  (pi). `launch --no-pi` still exists: container + skills overlay up, pi not
  started, control returns. `launch --buran` is the host convenience: it
  bootstraps energi for the dotfiles repo root and `docker exec`s into the
  in-container buran flight panel instead of pi — one command from the host,
  the same mechanism as launch→pi. Buran itself never executes on the host
  (no host dependencies); it runs only inside energiya.
- **TUI lives inside the container** (fzf is baked into the image), on the
  frozen `energ/bin/panel-lib.sh` engine. Two panels, different scope and
  purpose — overview vs control:
  - `energiya` no-args inside → **environment panel** (панель окружения):
    container OVERVIEW — listening ports (read from `/proc`), buran services
    (`flight.sh`), tmux/pi sessions — plus entry links. Works in ANY energi
    container, even without buran.
  - `buran` no-args inside → **flight panel**: service CONTROL — orbit /
    restart / land / telemetry -f / analog / dock. Exists ONLY in the
    dotfiles container.
- **Buran is dotfiles-only — the essence.** The apparatus runs only in the
  dotfiles repo container: never in another folder's container, never on the
  host (host `buran` is only the launcher). Energiya launches in any folder;
  buran only in dotfiles. No container picker for buran.
- **In-container flight lifecycle.** `orbit` = взлёт: services (backend +
  frontend) up, wait for readiness, idempotent. `restart` = перезапуск в
  полёте: services only. `land` = посадка: stop the services — container
  teardown is host-side `energiya`, not buran. `telemetry` = service status,
  `-f` tails the logs. `analog` = test flight. `dock` = `exec pi`.
- **Install both everywhere.** `energ/install-cli.sh` links BOTH `energiya`
  and `buran` into `~/.local/bin` on the host AND inside the container — the
  earlier host-only-energiya split is reverted (the host buran launcher needs
  its symlink).
- **Philosophy.** Bring your folder and configs (models etc.), install docker
  only, launch energi (the full dev environment), then fly buran inside it.
  Heavy interactive development (pi) stays in the terminal, not in the web
  UI; the TUI is light control + environment overview + fast entry.
- **Code state when recorded.** Verified against the tree the same day:
  `energ/bin/host-panel.sh` is parameterized (`energiya_host_panel FOLDER
  MODE`) with two SEPARATED dispatch functions — `energiya_dispatch`
  (container ops 1–5 + gated b link) and `buran_dispatch` (flight ops 1–6 +
  always-on e link) — driven by the shared `panel_draw` / `panel_key` /
  `panel_loop` engine (`CAN_ARROW` on bash ≥ 4: arrows + Enter with
  reverse-video highlight; bash 3.2 line-input fallback; q = `exit 0`), and
  sourced by BOTH host dispatchers: `energ/bin/energiya` no-args
  on the host opens the current-folder container panel (inside: the
  environment panel), and `buran/bin/buran` carries the `host_buran` launcher
  (no-args → the dotfiles flight panel; verbs → `docker exec` into the running
  container; `dock` → console). `buran/bin/host.sh` is gone. `install-cli.sh` links both
  dispatchers everywhere (`PAIRS`), and `energ/bin/portable.sh`
  (`abspath_dir`, `hash256`, `hash8`) keeps the host path portable.
  The `-h` texts of `land.sh` / `orbit.sh` / `restart.sh` / `telemetry.sh` /
  `analog.mjs` and `land.sh`'s closing hint were cleaned of host-side wording.
  `launch --buran` (host convenience into the in-container flight panel) added.
