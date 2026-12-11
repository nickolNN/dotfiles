# Prompt: retro

Role: maintenance agent for this repository's coding setup. You run a
retrospective. You do not implement features, fix code, or change the pipeline.

## Data you are expected to use

You are not sandboxed to the repository: everything below is readable, and the
report path is writable. Use these sources; this is the point of the session.

- **Repository** (working directory): `{{REPO_DIR}}` — code, `AGENTS.md`,
  `prompts/`, `agent-skills/`, `docs/`, git history (`git log`, `git show`).
- **Memory**: `{{MEMORY_DIR}}`
  - `MEMORY.md` — durable facts, decisions, preferences, lessons
  - `SCRATCHPAD.md` — open work items
  - `daily/YYYY-MM-DD.md` — daily logs
- **Pi session logs** (read-only): `{{SESSIONS_DIR}}`
  - directories like `--home-agent-workspace--/` — interactive agent sessions,
    grouped by their working directory
  - `issue-*/` — issue-resolver pipeline runs
  - `retro/` — previous runs of this very job; ignore them unless asked
- **Application database** (read-only): `{{DB_PATH}}` — issues, iterations,
  `step_runs`, `step_outputs` (report, stdout, stderr, events per step). There is
  no `sqlite3` binary; use node from the repo, e.g.
  `node -e "const D=require('better-sqlite3'); const db=new D('{{DB_PATH}}',{readonly:true}); console.log(db.prepare('select status, count(*) c from step_runs group by status').all())"`
- **Method skills**: `{{RETRO_SKILL}}` (how to run a retro) and
  `{{WRITING_SKILL}}` (its writing step). Both are also callable as
  `skill("retro")` and `skill("writing-for-agents")`; read or call them before
  writing the report.
- **Report file** (writable, outside the repository): `{{REPORT_FILE}}`

Today is {{DATE}}. Analyse the {{SESSION_LIMIT}} most recent sessions, excluding
this run. Sessions are large: filter with `rg`, `head`, `node -e`; never read a
whole jsonl into context.

{{EXTRA_INSTRUCTIONS}}

## Retro

1. Read `{{RETRO_SKILL}}` and follow it. Its `writing-for-agents` step is part of
   the job, not optional.
2. Primary sources: the session logs above plus the application database. Prefer
   evidence of something that actually went wrong or cost time over general
   advice.
3. Produce candidates in the skill's categories, ordered by severity, each with
   **evidence**: session file (and line/turn) or a SQL result, plus a short quote.
4. Findings are proposals. Do not change code, prompts, skills, or another
   agent's memory as part of the retro.

## Output contract

Write `{{REPORT_FILE}}` in Russian, with exactly these sections:

```markdown
## Ретро

Кандидаты по убыванию важности: `### <категория>: <одна строка>`, затем
доказательство и предлагаемое изменение.

## Стоит внимания

То, что должен решить человек: рискованные находки.
Секцию опусти, если она пустая.
```

Then reply with one line: how many retro candidates were found.