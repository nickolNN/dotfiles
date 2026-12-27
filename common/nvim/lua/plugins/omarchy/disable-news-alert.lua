-- Omarchy Linux only: silence LazyVim news popups.
-- File-level guard (not inline cond): this spec merges into LazyVim/LazyVim,
-- and a false cond on a merged fragment would disable LazyVim itself.
if vim.env.OMARCHY_PATH == nil then
  return {}
end

return {
  "LazyVim/LazyVim",
  opts = {
    news = {
      lazyvim = false,
      neovim = false,
    },
  },
}
