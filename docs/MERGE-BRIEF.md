# Merge brief — dotfiles ↔ Omarchy (execution contract)

Read this fully before acting. Global rules bind every task. Execute ONLY your
assigned task section. The orchestrator runs `dot deploy`, verification,
commits, and push — you do NOT deploy, commit, push, or create PRs.

## Goal

Sync the user's terminal experience across macOS and Omarchy Linux via this
git repo. Repo = source of truth; live files = symlinks (manifest-driven).
Theme authority = Linux Omarchy engine; snapshot travels via git.

## Repo layout (already restructured)

- `common/` — shared: tmux, nvim, alacritty, pi, cliamp, git, starship, lazygit, btop, zshrc
- `macos/` — Brewfile, alacritty-platform.toml (Mac overlay)
- `omarchy/` — hypr, shell.json, plugins/nickol.*, hooks, extensions, alacritty-platform.toml (Linux overlay), plugins.manifest
- `theme/active/` — generated theme snapshot (orchestrator captures)
- `bin/dot` — deploy|status|adopt|theme capture|apply (already written)
- `manifests/{linux,macos}.tsv` — TSV: `action<TAB>repo_rel<TAB>live_rel` (live rel to $HOME); actions link|copy|inject
- Root compat symlinks (alacritty→common/alacritty etc.) keep old Mac links alive; removal is backlog.
- `GLOSSARY.md`, `docs/DECISIONS.md`, `docs/BACKLOG.md` — settled vocabulary/decisions. Read DECISIONS.md.

## dot semantics (bin/dot, already implemented)

- `link`: live must be symlink→repo. If live is a regular file (Omarchy CLI
  replaced it via atomic mv), dot CAPTURES its content into the repo, backs up
  the live file (`<path>.bak.<epoch>`), restores the link.
- `inject`: jq deep-merge of a repo JSON partial into the live JSON file.
- `theme capture`: copies ~/.local/state/omarchy/current/theme/{alacritty.toml,pi.json,neovim.lua,btop.theme,colors.toml} + theme.name → theme/active/.
- `theme apply`: reverse (repo snapshot → live state), for manual snapshot edits.

## Global rules

- English in all code/comments/docs you write. Russian only in user-facing data.
- Repo is PUBLIC: never commit secrets. pi auth/models/mcp are gitignored.
- NEVER modify /usr/share/omarchy (read-only; reading is fine).
- Machine-local (do NOT sync, do NOT link): hypr/monitors.lua, hypr/input.lua,
  pi settings.json bulk (only retry+theme injected), secrets, sessions,
  omarchy generated state, backgrounds, third-party plugin code, ~/.bashrc whole file.
- Backups before replacing any live file: `<path>.bak.$(date +%s)`.
- Do not run `dot deploy`, `git commit`, `git push`, `omarchy refresh/reinstall`.
- Capture = copy live→repo. You prepare repo files; orchestrator links them.
- Return a concise summary: files created/changed, decisions made, warnings,
  verification results. No dumps, no logs.

## Task A — Omarchy layer capture + common adopts

Files you own: `omarchy/**` (EXCEPT omarchy/alacritty-platform.toml — Task B),
`common/git/**`, `common/starship.toml`, `common/lazygit/**`, `common/btop/**`,
`common/cliamp/**`.

1. Copy live → repo (these are customizations vs Omarchy defaults):
   - ~/.config/hypr/{bindings,looknfeel,autostart}.lua → omarchy/hypr/
     (NOT input.lua, NOT monitors.lua — machine-local; NOT hyprland.lua — near-default)
   - ~/.config/omarchy/shell.json → omarchy/shell.json (verify no secrets: jq strings scan)
   - ~/.config/omarchy/extensions/omarchy-menu.jsonc → omarchy/extensions/
   - ~/.config/omarchy/plugins/nickol.{cpu,memory,inference,render-mode,weather} → omarchy/plugins/ (whole dirs; these are the ONLY copies — vendor fully, exclude nothing except runtime caches if any)
   - ~/.config/omarchy/hooks/theme-set.d/10-owe-sync → omarchy/hooks/theme-set.d/
   - ~/.config/omarchy/hooks/post-update.d/dotfiles-deploy.hook → omarchy/hooks/post-update.d/
2. Check whether install-voxtype.hook, setup-fingerprint.hook, setup-agent.hook
   are Omarchy-installed: grep /usr/share/omarchy for their names/content. If
   Omarchy reinstalls them, do NOT sync (note in summary). If user-authored,
   copy to omarchy/hooks/post-update.d/ and report (orchestrator adds manifest lines).
3. Write `omarchy/hooks/theme-set.d/20-dot-theme-capture`:
   bash, `set -u`, runs `"$HOME/dotfiles/bin/dot" theme capture`. Short English comment.
4. Write `omarchy/plugins.manifest`: TSV `plugin_id<TAB>git_url` for the
   third-party git-clone plugins (dansmith888.bandwidth, dansmith888.gpu, hass,
   io.github.ivanvan08.tick, io.github.rawritude.aria2, kenny.nightlight,
   nejcc.disk-reclaim, omarchy-wireless-display, yuters.flight-radar). Get URLs
   via `git -C ~/.config/omarchy/plugins/<id> remote get-url origin`.
   io.voxtype.settings is hook-installed — exclude.
   Write `omarchy/bootstrap.sh`: reads plugins.manifest, clones missing plugins
   into ~/.config/omarchy/plugins/ (idempotent, skip existing). English comments.
5. Adopt into common (copy live → repo, then make portable):
   - ~/.config/git/config → common/git/config; replace `/usr/bin/gh` with `gh`
     in credential helpers (PATH-resolved, portable to Mac). Keep everything else.
   - ~/.config/starship.toml → common/starship.toml
   - ~/.config/lazygit/config.yml → common/lazygit/config.yml
   - ~/.config/btop/btop.conf → common/btop/btop.conf (check for machine-specific
     paths; if theme dir referenced, keep relative/standard)
   - cliamp: diff ~/.config/cliamp/config.toml vs common/cliamp/config.toml;
     if live has meaningful customizations, capture live→repo; else leave repo version.
6. Verify: bash -n on every .sh/.hook you wrote; jq . on shell.json; report file list.

## Task B — Terminal core merge (tmux, alacritty, nvim)

Files you own: `common/tmux/**`, `common/alacritty/**`, `common/nvim/**`,
`omarchy/alacritty-platform.toml`, `macos/alacritty-platform.toml`.

### tmux (common/tmux/tmux.conf)
Base = LIVE Omarchy ~/.config/tmux/tmux.conf (user prefers its look: theme-aware
named colors, PREFIX/COPY/ZOOM indicators, minimal statusline). Modify:
- Prefix: `C-a` everywhere (Ctrl-Space is taken by keyboard-layout switching).
  Replace `set -g prefix C-Space` → `C-a`; keep `prefix2 C-b`;
  `bind -N "Send prefix" C-a send-prefix`. Remove the C-Space send-prefix bind.
- The `?` popup shows Omarchy keybindings (wrong for our config): replace with
  standard `bind ? list-keys` (or keep popup only if it reads our conf — it doesn't; drop it).
- Add from repo version (common/tmux/tmux.conf currently holds the user's Mac
  config — read it before overwriting): OSC52 Ms terminal-override
  (`set -as terminal-overrides ',*:Ms=\E]52;%p1%s;%p2%s\007'`) and RGB override
  for xterm-256color. Keep Omarchy's `default-terminal tmux-256color`.
- DROP heading.sh and its status-right segment (decision). Delete common/tmux/heading.sh.
- All functional Omarchy settings stay (extended-keys csi-u, set-clipboard,
  mouse, vi-mode, base-index, renumber, focus-events).
- English comments only; translate any Russian comments from the old repo file
  if you keep those lines.

### alacritty
Split into common base + platform overlay (alacritty `general.import` merges
TOML files; verify precedence with `man 5 alacritty` or alacritty docs locally —
main file vs imports; design so keys are DISJOINT between base and overlay to
avoid precedence issues).
- `common/alacritty/alacritty.toml` (base, both platforms):
  - `general.import = ["~/.config/alacritty/platform.toml"]`
  - font: JetBrainsMono Nerd Font, size 14, all styles (Regular/Bold/Italic/BoldItalic)
  - `[terminal] osc52 = "CopyPaste"`
  - `[env] TERM = "xterm-256color"`
  - shell: `program = "zsh"`, `args = ["-l", "-c", "tmux attach || tmux"]`
  - keyboard CSI-u bindings (Shift+Return, Alt|Shift+Return) — present in BOTH
    live Linux config and repo Mac config; keep them.
  - NO colors, NO opacity, NO option_as_alt, NO Cmd bindings here.
- `omarchy/alacritty-platform.toml` (Linux overlay):
  - `general.import = ["~/.local/state/omarchy/current/theme/alacritty.toml"]`
  - window padding x/y 14, decorations "None" (from live Linux config)
  - any other Linux-specific keys from live ~/.config/alacritty/alacritty.toml
- `macos/alacritty-platform.toml` (Mac overlay):
  - `general.import = ["~/.config/alacritty/themes/omarchy-system.toml"]`
    (that path is a manifest link to theme/active/alacritty.toml)
  - from repo Mac config (common/alacritty/alacritty.toml BEFORE you overwrite —
    read it first, or `git show HEAD:alacritty/alacritty.toml`):
    option_as_alt "Both", opacity 0.8, blur true, decorations_theme_variant
    "Dark", dynamic_title, resize_increments, dynamic_padding,
    hide_when_typing, window dimensions 150x50, and the Cmd/Cyrillic keyboard
    bindings block (keep the explanatory English comments; the Cyrillic
    key values are data, fine).
  - Mac title "Алакритя" is user-facing data — may keep.
- Old repo themes (common/alacritty/themes/*.toml) stay as legacy fallback (backlog).

### nvim (union merge; repo core wins, Omarchy plugins conditional)
Live ~/.config/nvim and repo common/nvim are BOTH LazyVim. Merge:
- Base = repo common/nvim (user's LazyVim + pi-integration + formatting + blink etc.).
- Add Omarchy-only plugins from live into common/nvim/lua/plugins/omarchy/
  (new subdir), each guarded `cond = function() return vim.env.OMARCHY_PATH ~= nil end`
  (or `enabled`): theme-hotreload (omarchy-theme-hotreload.lua), all-themes.lua,
  remote_clipboard (Wayland-only; it's a config module — put
  lua/config/remote_clipboard.lua and call setup() in options.lua ONLY when
  OMARCHY_PATH set), disable-news-alert.lua.
  Read live versions; preserve their English comments; translate Russian if any.
- config/options.lua: repo version wins (colorcolumn 100, sessionoptions,
  blink settings) + add conditional remote_clipboard.setup() for Linux.
- config/keymaps.lua, config/lazy.lua: merge diffs (repo wins on conflict;
  keep live-only additions if meaningful — inspect the 6–21 line diffs).
- colorscheme authority = theme snapshot on BOTH platforms:
  - Linux: omarchy theme-hotreload plugin (conditional) handles it.
  - Mac: manifest links theme/active/neovim.lua → lua/plugins/omarchy-theme.lua.
  - Repo's legacy hackerman colorscheme.lua: make it a fallback ONLY when no
    omarchy theme spec is present (guard: disable on Linux; on Mac the snapshot
    spec overrides via LazyVim colorscheme opts). Simplest: delete
    colorscheme.lua content's active colorscheme setting and leave a comment
    that the theme snapshot owns colorscheme; keep file as legacy fallback
    guarded by `vim.env.OMARCHY_PATH == nil and not vim.g.omarchy_theme` —
    use your judgment, document choice in summary.
- lazyvim.json: repo version wins; check live-only extras worth keeping.
- Live-only default LazyVim template files (example.lua, gitsigns.lua, mason.lua,
  noice.lua, nvim-lspconfig.lua, formatting.lua, lualine-transparent.lua):
  inspect — if pure template defaults, do NOT copy; if customized, merge. Report.
- DO NOT copy lazy-lock.json (gitignored).
- Verify: `nvim --headless "+Lazy! sync" +qa` is NOT allowed (network/state);
  instead `nvim --headless -c 'lua print(vim.inspect(require("lazy.core.config").spec))' -c qa`
  may be heavy — just do `luac -p` style syntax check if available, or
  `nvim --headless "+lua dofile('init.lua')" +qa` risky. Use: `nvim --headless -u NONE
  -c "lua assert(loadfile('common/nvim/init.lua'))" -c qa` for syntax only,
  and report that full plugin verification happens at deploy time.

## Task C — pi partial, zshrc, zsh install, theme wiring

Files you own: `common/pi/settings.partial.json`, `common/zshrc`,
`macos/zshrc` (symlink→common/zshrc if needed), zsh package install.

1. `common/pi/settings.partial.json`:
   ```json
   { "retry": { "enabled": true, "maxRetries": 4, "baseDelayMs": 15000, "maxAgentDelayMs": 60000 }, "theme": "omarchy-system" }
   ```
   (retry values from repo's old pi/settings.json — verify via
   `git show HEAD:pi/settings.json`; theme name is the Omarchy-generated pi
   theme, same on both platforms.)
2. `common/zshrc` — reconstruct from the documented stack (repo AGENTS.md
   "Shell" section; the live Mac zshrc is unreachable, user will reconcile later):
   - `typeset -U path` array assignments, never PATH scalar
   - compinit → fzf key-bindings → zsh-autosuggestions → zsh-syntax-highlighting (LAST)
   - platform branches: Mac (brew paths /opt/homebrew, nvm lazy-load from
     `default` alias, do NOT source nvm.sh at startup) vs Linux
     (/usr/share/zsh/plugins/... or Arch package paths; fzf key-bindings
     /usr/share/fzf/key-bindings.zsh; no nvm unless present)
   - PI_CODING_AGENT_DIR=~/.config/pi on Mac only (Linux uses ~/.pi/agent default)
   - source ~/.zshrc.local if exists (untracked, machine secrets)
   - Omarchy bash integration is NOT touched (zsh is terminal-only, no chsh)
   - English comments; verify `zsh -n common/zshrc` after zsh installed.
3. Install zsh stack on Linux: `omarchy pkg add zsh fzf zsh-autosuggestions
   zsh-syntax-highlighting` (check exact Arch package names first:
   `pacman -Ss zsh-autosuggestions` etc.; use omarchy pkg add — it handles
   privilege). If a package is AUR-only, `omarchy pkg aur add`. Report what
   was installed. Do NOT chsh.
4. macos/zshrc: if manifest links macos/zshrc, make it a symlink to
   ../common/zshrc (relative) OR report that manifest should link common/zshrc
   directly (orchestrator fixes manifests — just report).
5. Theme wiring check: confirm theme/active/ will be consumed by manifests
   (read manifests/*.tsv); no action needed if orchestrator captures. Report
   any missing Mac-side theme target dirs that deploy must create.

## Verification (each task)

- bash -n on scripts; jq . on JSON; zsh -n on zshrc (Task C, after install).
- Report: files touched (paths), key decisions, warnings, anything the
  orchestrator must fix in manifests or deploy.
