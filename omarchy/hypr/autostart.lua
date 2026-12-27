-- Extra autostart processes.
-- o.launch_on_start("my-service")

-- Tracks whether the clipboard holds an image or text for the SUPER+V binding.
-- Runs outside the compositor: a blocked wl-paste in Lua freezes the desktop.
o.exec_on_start("omarchy-clipboard-kind")

