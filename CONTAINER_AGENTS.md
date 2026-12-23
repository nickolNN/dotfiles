# Container toolchain (dotfiles-agent)

The concrete tool map for the `dotfiles-agent` container; the abstract principle (the tool that owns the job before its shell equivalent) lives in `GLOBAL_AGENTS.md`.

## Verify in the order the tools fail

1. **Compile / typecheck.** A change that does not compile fails everything
   after it. TypeScript: `npx tsc --noEmit` in the repository — there is no
   global `tsc`, and the check is project-wide, so it cannot be scoped to your
   files; run it once, at the end. Go: `go build ./...`.
2. **Lint, with autofix where the repository allows it.** Installed globally:
   `eslint_d` (the eslint daemon, takes eslint arguments including `--fix`),
   `stylelint`, `golangci-lint`. NOT global: `eslint`, `prettier`, `tsc`,
   `stylua`, `golines`, `ruff`, `biome`, `oxlint` — use the repository's own
   through `npx`. Lint the files you changed, not the repository.
3. **The tests that cover your change.** Name the test files, or use the
   runner's related-test selection (`vitest related <files>`,
   `jest --findRelatedTests <files>`). The full suite belongs to whoever owns
   the whole: in the issue-resolver pipeline that is the `test` step, and N
   workers running it at once is N× the wait on a shared machine.

Leave your scope clean — every run green for the files you touched, with the
real output reported. A rung the repository does not have is skipped, not
invented.

## Navigation and execution

- Batch local lookups with `codemode`; internet calls stay sequential and
  paced (`GLOBAL_AGENTS.md` → Internet & browser tools).
- Code intelligence: prefer tools like
  language server providers to navigate the code, including ones provided by
  pi-lens tools (`symbol_search`, `project_report`,
  `module_report`, `read_symbol`, `read_enclosing`, `lsp_navigation`,
  `ast_grep_search`, `lens_diagnostics`). Per-question triggers live in
  `issue-resolver/prompts/lens.md`. A cold index answers
  `available: false` and starts a background build — retry once, then decide.
- Browser: MCP web tools first, `agent-browser` (system Chromium) as the
  fallback; playwright/puppeteer for scripted scenarios. Binaries are the
  image's own version (`PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`).
- Local proxy: `nginx` is installed — serve a repository's local proxy config
  natively; docker-in-docker does not work here.

The full toolchain snapshot, durability and networking rules are in the
`container-environment` skill; `dotfiles-agent/Dockerfile` is the authoritative
list of what is installed.
