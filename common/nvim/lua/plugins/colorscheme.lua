-- The theme snapshot owns the colorscheme on both platforms:
--   Linux: lua/plugins/theme.lua links the Omarchy theme spec (manifest).
--   macOS: lua/plugins/omarchy-theme.lua links theme/active/neovim.lua.
-- Legacy hackerman fallback, active only when no theme spec is present
-- (e.g. a fresh clone before the first deploy). Always disabled on Omarchy.
if vim.env.OMARCHY_PATH ~= nil then
  return {}
end

local plugins_dir = vim.fn.stdpath("config") .. "/lua/plugins/"
if
  vim.fn.filereadable(plugins_dir .. "theme.lua") == 1
  or vim.fn.filereadable(plugins_dir .. "omarchy-theme.lua") == 1
then
  return {}
end

return {
  {
    "OwaisQuadri/hackerman.nvim",
    priority = 1000,
  },
  {
    "LazyVim/LazyVim",
    opts = {
      colorscheme = "hackerman",
    },
  },
}
