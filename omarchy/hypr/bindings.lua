-- Keep only your personal keybinding overrides here. Add new bindings or
-- unbind defaults before replacing them.

-- See current bindings and descriptions:
--   omarchy menu keybindings --print

-- To disable every Omarchy default binding, set this in
-- ~/.config/hypr/hyprland.lua before require("default.hypr.omarchy"), then add
-- only the bindings you want below:
--   omarchy_default_bindings = false

-- To disable all preinstalled app/webapp bindings, set:
--   omarchy_preinstalled_bindings = false

-- Add a new binding.
-- o.bind("SUPER + SHIFT + R", "SSH", "alacritty -e ssh your-server")

-- Change an existing binding by unbinding it first, then binding the key again.
-- This example changes SUPER+SPACE from the launcher to the Omarchy root menu.
-- hl.unbind("SUPER + SPACE")
-- o.bind("SUPER + SPACE", "Omarchy menu", "omarchy-menu toggle root")

-- Disable a default binding without replacing it.
-- hl.unbind("SUPER + SHIFT + B")

-- No ChatGPT account, no need for the stock chatgpt.com webapp on Cmd+Shift+A.
hl.unbind("SUPER + SHIFT + A")

-- Logitech MX Keys examples:
-- o.bind("SUPER + SHIFT + S", nil, "omarchy-capture-screenshot")
o.bind("F9", nil, "voxtype record toggle")
-- o.bind("SUPER + PERIOD", nil, "omarchy-shell shell toggle omarchy.emojis")

-- Command+Tab switches windows (macOS muscle memory); Option+Tab switches
-- workspaces. On this keyboard SUPER *is* Command and ALT *is* Option.
--
-- Takes over, from Omarchy's defaults:
--   SUPER + TAB        was Next workspace
--   SUPER + SHIFT + TAB was Previous workspace
--   ALT + TAB           was Focus on next window (+ Reveal active window on top)
--   ALT + SHIFT + TAB   was Focus on previous window (+ Reveal active window on top)
-- Left alone: SUPER + CTRL + TAB (Former workspace), SUPER + ALT + TAB (group
-- cycling), CTRL + ALT + TAB (monitor switching), SUPER + mouse wheel (workspaces).
hl.unbind("SUPER + TAB")
hl.unbind("SUPER + SHIFT + TAB")
hl.unbind("ALT + TAB")
hl.unbind("ALT + SHIFT + TAB")

-- Window cycling on Command.
o.bind("SUPER + TAB", "Focus on next window", hl.dsp.window.cycle_next())
o.bind("SUPER + TAB", "Reveal active window on top", hl.dsp.window.bring_to_top())
o.bind("SUPER + SHIFT + TAB", "Focus on previous window", hl.dsp.window.cycle_next({ next = false }))
o.bind("SUPER + SHIFT + TAB", "Reveal active window on top", hl.dsp.window.bring_to_top())

-- Workspace cycling on Option.
o.bind("ALT + TAB", "Next workspace", hl.dsp.focus({ workspace = "e+1" }))
o.bind("ALT + SHIFT + TAB", "Previous workspace", hl.dsp.focus({ workspace = "e-1" }))

-- Dictation keys from before Alt + Space and Right Alt became the defaults.
-- Remove these lines to give the keys back to applications.
if o.dictation_installed and o.dictation_installed() then
  o.rebind("SUPER + CTRL + X", "Toggle dictation", "omarchy-dictation toggle")
end

-- Copy and paste follow the macOS convention: Command copies and pastes
-- everywhere, while Ctrl stays with the application (Ctrl+C keeps interrupting
-- a process).
--
-- Omarchy's defaults pass the letter as a keysym ("V", "C"), and Hyprland looks
-- that keysym up in the ACTIVE keyboard layout. With the Russian layout active
-- there is no Latin "v" on any key, so every press dies with
--   send_key_state: key not found
-- and shows up as a red "Runtime error in lua" notification. Keycodes and
-- non-letter keysyms ("Insert") resolve in every layout, so the chords below use
-- those: code:55 is V, code:54 is C, code:38 is A, code:53 is X.
--
-- Which paste to send in a terminal depends on the clipboard. Pi, Neovim and
-- Helix read an image from the clipboard themselves on Ctrl+V, while the
-- terminal's own paste (Shift+Insert, from alacritty.toml) handles text. That
-- answer comes from a small file kept up to date by omarchy-clipboard-kind —
-- never from a probe here, because Lua runs on the compositor's main thread and
-- a blocking wl-paste freezes the whole desktop.
local clipboard_kind_file = (os.getenv("XDG_RUNTIME_DIR") or "/tmp") .. "/clipboard-kind"

local function clipboard_has_image()
  local file = io.open(clipboard_kind_file, "r")
  if not file then
    return false
  end

  local kind = file:read("l") or ""
  file:close()
  return kind == "image"
end

local function active_window_is_terminal()
  local window = hl.get_active_window()
  if not window then
    return false
  end

  for _, tag in ipairs(window.tags or {}) do
    if tag:gsub("%*$", "") == "terminal" then
      return true
    end
  end

  return false
end

local function send_key_once(mods, key)
  return function()
    hl.dispatch(hl.dsp.send_key_state({ mods = mods, key = key, state = "down" }))

    -- Split down/up: a single send_shortcut can leave synthetic key state stuck.
    hl.timer(function()
      hl.dispatch(hl.dsp.send_key_state({ mods = mods, key = key, state = "up" }))
    end, { timeout = 50, type = "oneshot" })
  end
end

o.rebind("SUPER + C", "Universal copy", function()
  if active_window_is_terminal() then
    send_key_once("CTRL", "Insert")() -- alacritty's Copy
  else
    send_key_once("CTRL", "code:54")()
  end
end)

o.rebind("SUPER + V", "Universal paste", function()
  if active_window_is_terminal() then
    if clipboard_has_image() then
      send_key_once("CTRL", "code:55")() -- the TUI reads the image itself
    else
      send_key_once("SHIFT", "Insert")() -- alacritty's Paste
    end
  else
    send_key_once("CTRL", "code:55")()
  end
end)

o.rebind("SUPER + A", "Select all", send_key_once("CTRL", "code:38"))
o.rebind("SUPER + X", "Universal cut", send_key_once("CTRL", "code:53"))

-- Screenshot key (the physical button sends SUPER + SHIFT + 4, macOS Cmd+Shift+4
-- style). Omarchy defaults bind SUPER + SHIFT + <digit> to "Move window to
-- workspace N" by keycode, so that press moved the active window to workspace 4
-- instead of capturing. Keycode form keeps it layout-independent like the rest
-- of the digit binds. Moving a window to workspace 4 stays on SUPER + SHIFT + ALT + 4.
hl.unbind("SUPER + SHIFT + code:13")
-- Raw omasnap: shows the on-screen preview with Pin and Edit for a few
-- seconds after the capture. The omarchy-capture-screenshot wrapper forces
-- --notify, which replaces that preview with a toast; a toast is easy to
-- miss (and silent while notification silencing is on).
o.bind("SUPER + SHIFT + code:13", "Screenshot", "omasnap")

-- Same for Print: the stock binding uses the wrapper (toast only, no
-- on-screen preview).
hl.unbind("PRINT")
o.bind("PRINT", "Screenshot", "omasnap")

