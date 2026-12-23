# Subagent Example

Delegate tasks to specialized subagents with isolated context windows.

## Local fork of the upstream example

Vendored from `@earendil-works/pi-coding-agent/examples/extensions/subagent` and changed to fit the
rules agreed for this container. Upstream behaviour is described below; these points override it.

- **Concurrency is divided, not fixed.** `PI_SUBAGENT_MAX_CONCURRENCY` sets how many children run at
  once; unset, it is upstream's `4`. The engine divides the measured provider capacity between the
  executors that run at once — `max(1, floor(4 / executors))` — so a spawn that runs alone (refine,
  review, test, pr, report, devops, a stage coordinator, the final lead) gets the full four, and a wave
  of four workers gets one each. Peak streams stay at four either way, which is where the provider
  saturates. Outside the engine the variable is unset: an interactive session has no declared budget
  and a human waiting on wall-clock.
- **Depth is one, by exclusion rather than by starvation.** Every child is spawned with
  `--exclude-tools subagent,room_*,question,round,goal_*`, so it cannot delegate further, cannot block
  on an interactive question, and cannot complete the caller's goal. The `room_*` entry stays as
  defense-in-depth (see the next point). Children load
  extensions, skills and MCP like any other session: a child gets the tools its work needs, including
  pi-lens and codemode. `--exclude-tools` is applied after every other selection option, MCP included.
- **Rooms are gone; the room guards stay as defense-in-depth.** The rooms package
  (`pi-agents-talk-to-each-other`) was removed from the image. The `room_*` tool exclusion and the
  `PI_AGENT_ROOM` deletion from the child environment remain, so a child could not join a room even
  if the package were ever reinstalled.
- **Tool policy is per child, via `excludeTools` frontmatter.** `tools:` is an allowlist and plain names
  replace the whole selection, which would drop pi-lens; `excludeTools:` subtracts from the full set
  instead. A read-only child uses `tools: +grep,+find,+ls` (additive, because grep/find/ls are not in the
  default selection) plus an `excludeTools` list removing bash, powershell, write, edit,
  `ast_grep_replace`, `agent-browser`, `mcp__chrome_devtools__*`, `pi_lens_activate_tools`,
  `memory_write`, `memory_forget`, `memory_restore` and `scratchpad`. Browser MCP and memory mutation are
  excluded because the engine's read-only guard lives in the parent process and children do not load it.
  `pi_lens_activate_tools` is excluded because it can dynamically activate `ast_grep_replace`.
  `--exclude-tools` does catch dynamic activation — `_isAllowedTool` filters every tool-set path,
  including tools set by extensions (`agent-session.js:1217`, callers at 3023/3025/3055/3067) — but the
  activation tool is excluded anyway, so a read-only child cannot spend a turn asking for a writer.
- **`PI_SUBAGENT_SCOPE` is a ceiling, not a default.** When it is set it wins over the tool's
  `agentScope` argument, so a step cannot widen its own roster: with `project`, user-scope agents are
  not loaded at all and a writing `worker` is absent from a review step instead of forbidden by prose.
  The engine sets it per step. Unset (interactive use), the argument chooses and `user` is the default.
- **Children are spawned with `--approve`**, matching the engine: a child's cwd is the caller's
  working folder (the engine-owned issue workspace), never a checkout, so the repositories' own
  `.pi` stays out of reach while pi-lens sees a trusted project and keeps LSP, project linters and
  PATH. Under `--no-approve` a child ran untrusted and pi-lens degraded silently — `--mode json`
  suppresses its banner, so nothing surfaced to the caller.
- **Children inherit the push guard.** `PI_PUSH_GUARD_PATH` (set by the engine's `stepAgentEnv`) is
  passed to the child as `--extension`, so `git push` is blocked there exactly as in its parent —
  including a push hidden in `&&`, `;`, a pipeline, `$(…)`, backticks, `sh -c`, `xargs` or `eval`.
  Pushing belongs to the engine; committing is allowed and is not blocked. Unset (interactive use),
  no guard is added.
- **Children share the caller's process group, so killing the caller reaps them.** Children are
  spawned *without* `detached`, which keeps them in the group of the `pi` process that spawned them.
  The engine spawns each step as a group leader and kills the whole group on finish, abort and timeout,
  so a `SIGKILL` — which runs no shutdown handler — still takes the children with it. Detaching them
  here would put each child in its own group and orphan them on exactly that path. Live children are
  also tracked and `session_shutdown` terminates whatever is still running, covering a graceful exit.
- **Child usage is returned to the caller.** The tool result carries `usage`, so pi adds the child's
  tokens and cost to the calling session's totals, including RPC session totals. Upstream drops them.
- **No agent pins a model.** The upstream `claude-*` ids do not exist here, and any hardcoded id breaks
  portability. Every agent omits `model`, so a child inherits the calling session's model and thinking
  level (`inheritsDispatchConfig` in `index.ts`). A child may pin `model` and `thinking` in frontmatter
  when portability is not a concern; a pinned `model` without a pinned `thinking` drops the inherited
  thinking level. Tier patterns such as `model: flash` also work, because
  pi resolves `--model` by fuzzy substring; the winner is the lowest `rank`, then an alias id
  (undated or `-latest`) over dated builds, then `b.id.localeCompare(a.id)` — string order, not
  version order, with no capability filter — so they are deliberately not used.
- **`viewer` is new, and needs a caller whose model accepts images.** It reads an image and returns text
  facts, so a screenshot never enters the caller's context. Reading an image into a long-lived session
  was measured to cut generation throughput from 72.8 to 25.7 tok/s and to break provider-side caching.
  Since the child inherits the caller's model, a text-only caller cannot use `viewer`.

Prefer the read-only classes for delegation. A writing child is the expensive class and must not share
a repository with another writer. Measured cost: a child with extensions, skills and MCP peaks at
524 MB across 5 processes and starts in 4.4 s, close to a full engine step agent; a child stripped with
`--no-extensions --no-skills` peaks at 131 MB in 3.0 s. A read-only child carrying pi-lens costs the
full amount, because pi-lens starts a language server. That stripped variant is a measurement, not
what this extension spawns: no child gets `--no-extensions` today, and adding it would also disable
pi's built-in extensions — `codemode` and the `skill` tool with them. Stripping discovery and keeping
`codemode` takes `-e builtin:codemode` next to the flag.

## Features

- **Isolated context**: Each subagent runs in a separate `pi` process
- **Streaming output**: See tool calls and progress as they happen
- **Parallel streaming**: All parallel tasks stream updates simultaneously
- **Markdown rendering**: Final output rendered with proper formatting (expanded view)
- **Usage display**: Shows turns, tokens, cost, and context usage inside each subagent result
- **Abort support**: Ctrl+C propagates to kill subagent processes

## Structure

```text
subagent/
├── README.md            # This file
├── index.ts             # The extension (entry point)
├── agents.ts            # Agent discovery logic
├── agents/              # Sample agent definitions
│   ├── scout.md         # Fast recon, returns compressed context
│   ├── planner.md       # Creates implementation plans
│   ├── reviewer.md      # Code review
│   └── worker.md        # General-purpose (full capabilities)
└── prompts/             # Workflow presets (prompt templates)
    ├── implement.md     # scout -> planner -> worker
    ├── scout-and-plan.md    # scout -> planner (no implementation)
    └── implement-and-review.md  # worker -> reviewer -> worker
```

## Installation

From the repository root, symlink the vendored files — not the upstream examples, which pin models
and lack the tool policy:

```bash
# Symlink the extension (must be in a subdirectory with index.ts)
mkdir -p ~/.pi/agent/extensions/subagent
ln -sf "$(pwd)/pi/extensions/subagent/index.ts" ~/.pi/agent/extensions/subagent/index.ts
ln -sf "$(pwd)/pi/extensions/subagent/agents.ts" ~/.pi/agent/extensions/subagent/agents.ts

# Symlink agents
mkdir -p ~/.pi/agent/agents
for f in pi/agents/*.md; do
  ln -sf "$(pwd)/$f" ~/.pi/agent/agents/$(basename "$f")
done

# Symlink workflow prompts
mkdir -p ~/.pi/agent/prompts
for f in pi/extensions/subagent/prompts/*.md; do
  ln -sf "$(pwd)/$f" ~/.pi/agent/prompts/$(basename "$f")
done

# Resolve the extension's own imports for editors and vitest
bash pi/extensions/subagent/link-pi-deps.sh
```

The extension runs inside the globally installed pi, so its bare imports resolve
only in that process. `link-pi-deps.sh` links the same packages into
`pi/extensions/subagent/node_modules` (gitignored) so `tsc` and the issue-resolver
guard test that imports `agents.ts` see one copy. Set `PI_GLOBAL_NODE_MODULES` if
the global install lives elsewhere.

## Security Model

This tool executes a separate `pi` subprocess with a delegated system prompt and tool/model configuration.

**Project-local agents** (`.pi/agents/*.md`) are repo-controlled prompts that can instruct the model to read files, run bash commands, etc.

**Default behavior:** Only loads **user-level agents** from `~/.pi/agent/agents`.

To enable project-local agents, pass `agentScope: "both"` (or `"project"`). Only do this for repositories you trust.

When running interactively, the tool prompts for confirmation before running project-local agents unless the session trust context reports trusted and the agents come from that session project's `.pi/agents` directory. Agents loaded from another task `cwd` still require confirmation. Set `confirmProjectAgents: false` to disable confirmation.

**Operator-owned roster** (`PI_SUBAGENT_ROSTER_DIR`) is a directory the launcher
writes itself. It loads regardless of `agentScope` and its agents are `user`-owned,
so the confirmation above never selects them. Use it for a generated roster: a
freshly created working directory is untrusted, and a `project`-scoped agent there
would raise a dialog that a non-interactive run has nobody to answer.

**Allow-list** (`PI_SUBAGENT_ALLOW`) is a ceiling, not a default: when set, only
those comma-separated names are discoverable, and an empty value allows none. A
caller cannot widen it by asking for another `agentScope`. It restricts the roster
without rewriting files, so concurrent runs sharing one roster cannot race.

## Usage

### Single agent

```text
Use scout to find all authentication code
```

### Parallel execution

```text
Run 2 scouts in parallel: one to find models, one to find providers
```

### Chained workflow

```text
Use a chain: first have scout find the read tool, then have planner suggest improvements
```

### Workflow prompts

```text
/implement add Redis caching to the session store
/scout-and-plan refactor auth to support OAuth
/implement-and-review add input validation to API endpoints
```

## Tool Modes

| Mode | Parameter | Description |
| ------ | ----------- | ------------- |
| Single | `{ agent, task }` | One agent, one task |
| Parallel | `{ tasks: [...] }` | Multiple agents run concurrently (max 8, 4 concurrent) |
| Chain | `{ chain: [...] }` | Sequential with `{previous}` placeholder |

## Output Display

**Collapsed view** (default):

- Status icon (✓/✗/⏳) and agent name
- Last 5-10 items (tool calls and text)
- Usage stats: `3 turns ↑input ↓output RcacheRead WcacheWrite $cost ctx:contextTokens model`

**Expanded view** (Ctrl+O):

- Full task text
- All tool calls with formatted arguments
- Final output rendered as Markdown
- Per-task usage (for chain/parallel)

**Parallel mode streaming**:

- Shows all tasks with live status (⏳ running, ✓ done, ✗ failed)
- Updates as each task makes progress
- Distinguishes pending, running, completed, failed, and aborted tasks
- Returns each completed task summary to the parent model with its own 50 KB limit
- Returns failure diagnostics from stderr/error messages when a child exits before producing output

**Tool call formatting** (mimics built-in tools):

- `$ command` for bash
- `read ~/path:1-10` for read
- `grep /pattern/ in ~/path` for grep
- etc.

## Agent Definitions

Agents are markdown files with YAML frontmatter:

```markdown
---
name: my-agent
description: What this agent does
tools: +grep,+find,+ls
excludeTools: bash,write,edit
---

System prompt for the agent goes here.
```

When `model` is omitted, the subagent inherits the dispatching session's active model and thinking level.
`thinking` pins the child's thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`;
any other value is ignored) and wins over inheritance, so a child that pins `model` can pin its thinking
too. Without `thinking`, a child that pins `model` gets no `--thinking` flag at all.
`tools` accepts plain names (replaces the whole selection) or `+name`/`-name` modifiers (adjusts the
default selection); the two forms cannot be mixed. `excludeTools` accepts names and `*` patterns and is
always applied last.

**Locations:**

- `~/.pi/agent/agents/*.md` - User-level (with `agentScope: "user"` or `"both"`)
- `.pi/agents/*.md` - Project-level (only with `agentScope: "project"` or `"both"`)

Project agents override user agents with the same name when `agentScope: "both"`.

## Sample Agents

| Agent | Purpose | Model | Tools |
| ------- | --------- | ------- | ------- |
| `scout` | Fast codebase recon | inherited | read, grep, find, ls, bash |
| `planner` | Implementation plans | inherited | read, grep, find, ls |
| `reviewer` | Code review | inherited | read, grep, find, ls, bash |
| `worker` | General-purpose | inherited | full set minus the mandatory exclusions |
| `viewer` | Reads an image, returns text facts | inherited | read |

## Workflow Prompts

| Prompt | Flow |
| -------- | ------ |
| `/implement <query>` | scout → planner → worker |
| `/scout-and-plan <query>` | scout → planner |
| `/implement-and-review <query>` | worker → reviewer → worker |

## Error Handling

- **Exit code != 0 or signal termination**: Tool returns an error with preserved stderr/output
- **Spawn errors**: Tool returns the spawn diagnostic
- **stopReason "error"**: LLM error is propagated with its error message
- **Abort**: Ctrl+C sends SIGTERM, escalates to SIGKILL after five seconds if needed, and preserves partial details/usage
- **Chain mode**: Stops at the first failing step and reports which step failed

## Limitations

- Output truncated to last 10 items in collapsed view (expand to see all)
- Single and chain output is capped at 50 KB/2,000 lines; full results remain in tool details
- Parallel output keeps a separate 50 KB budget per task, allowing up to roughly 400 KB across eight tasks
- Child usage is returned in the tool result and added to the calling session's totals
- Agents are snapshotted from each task's effective cwd when the tool invocation starts; relative task cwd values resolve from the session cwd
- Parallel mode limited to 8 tasks; how many run at once is `PI_SUBAGENT_MAX_CONCURRENCY` (unset: 4, engine: 1)
