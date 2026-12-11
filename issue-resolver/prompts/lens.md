## Read code with the lenses, not with grep

Before you grep code, name the lens that owns the question — each bullet below is
a trigger. A cold index answers `available: false` and starts a background build:
retry the same call once after doing other work, then decide. One cold answer is
not a verdict on the tool.

- **A name you know** — `symbol_search` (ranked; `file:`/`ext:`/`-file:` filters),
  then `read_symbol` for that one body.
- **No name yet** — `project_report` ranks the hubs and names the entry points;
  `module_report` outlines one file so you read a symbol instead of 800 lines
  around it; `read_enclosing` gives the function around a line number.
- **"Where is this called from?"** — `lsp_navigation` (definition/references).
  `grep` finds the string; the language server finds the binding, including the
  call that goes through a re-export.
- **After touching several files** — `lens_diagnostics` with `source: "lsp"`,
  `scope: "paths"` and the files you edited, before running the build. An empty
  result from a language with no LSP server proves nothing: fall back to the build.
- **A shape, not a name** — `ast_grep_search` (a call with two arguments, a
  `switch` on an enum); `ast_grep_replace` for a mechanical rename across files.

Text search stays right for text: config values, log lines, prose. For code
intelligence it is the slowest option and the one that misses.

The `pi-lens-lsp-navigation` and `pi-lens-ast-grep` skills carry the full parameter
tables — call one when a call returns nothing or a batch is slow.
