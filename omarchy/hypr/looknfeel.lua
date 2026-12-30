-- Change the default Omarchy look'n'feel.

-- Make the active window obvious: unfocused windows become see-through.
-- Omarchy's own default is "0.985 0.96", which is far too subtle to notice.
-- Values are "active inactive"; " override" makes each one absolute instead of
-- multiplied onto other rules. Keyed on Omarchy's "default-opacity" tag, so the
-- apps that opt out of it (Steam, qemu, PiP, video players) keep their
-- own opacity. See https://wiki.hypr.land/Configuring/Basics/Window-Rules/
o.window({ tag = "default-opacity" }, { opacity = "1.0 override 0.85 override" })

-- Browsers opt out of the default-opacity tag (Omarchy gives them "1.0 0.985"),
-- so they need their own rule to dim. Third value is fullscreen, left at 1.0 so
-- an unfocused fullscreen tab (video, presentations) stays clean. YouTube and
-- Zoom web-app wrappers are tagged out of chromium-based-browser upstream, so
-- they keep their opacity as well.
o.window({ tag = "chromium-based-browser" }, { opacity = "1.0 override 0.85 override 1.0 override" })
o.window({ tag = "firefox-based-browser" }, { opacity = "1.0 override 0.85 override 1.0 override" })

-- btop floats over the tiling via Omarchy's floating-window tag (875x600 =
-- 75x23 cells at font 14, under btop's 80x24 minimum for cpu/mem/net/proc, so
-- it warns "Terminal size too small"). Tag size rules override class size
-- rules, and a later tag rule wins over an earlier one — so give btop its own
-- tag with a larger float (~95x29 cells) without resizing every other float.
o.window("org.omarchy.btop", { tag = "+btop-float" })
o.window({ tag = "btop-float" }, { size = { 1100, 760 } })

-- https://wiki.hypr.land/Configuring/Basics/Variables/#general
-- hl.config({
--   general = {
--     -- No gaps between windows or borders.
--     gaps_in = 0,
--     gaps_out = 0,
--     border_size = 0,
--
--     -- Change to niri-like side-scrolling layout.
--     layout = "scrolling",
--   },
-- })

-- https://wiki.hypr.land/Configuring/Basics/Variables/#decoration
-- hl.config({
--   decoration = {
--     -- Use round window corners.
--     rounding = 8,
--
--     -- Dim unfocused windows (0.0 = no dim, 1.0 = fully dimmed).
--     dim_inactive = true,
--     dim_strength = 0.15,
--   },
-- })

-- https://wiki.hypr.land/Configuring/Basics/Variables/#animations
-- hl.config({
--   animations = {
--     -- Disable all animations.
--     enabled = false,
--   },
-- })

-- https://wiki.hypr.land/Configuring/Basics/Variables/#layout
-- hl.config({
--   layout = {
--     -- Avoid overly wide single-window layouts on wide screens.
--     single_window_aspect_ratio = { 1, 1 },
--   },
-- })

-- https://wiki.hypr.land/Configuring/Layouts/Scrolling-Layout/
-- hl.config({
--   scrolling = {
--     -- See only one column per screen instead of two.
--     column_width = 0.97,
--   },
-- })

-- Opt another application in to Omarchy's standard transparency.
-- Find its class with: hyprctl clients
-- o.transparent_window("my-app")
-- o.transparent_window("my-app", "0.9 0.85") -- Custom active/inactive opacity.

-- Enable VRR (adaptive sync) for fullscreen windows only. The M32U supports
-- FreeSync over DP; without it a game whose frame rate does not evenly divide
-- the 143.99Hz refresh shows judder even at high FPS. Desktop windows stay
-- fixed-rate so the shell and browsers do not flicker.
hl.config({ misc = { vrr = 2 } })
