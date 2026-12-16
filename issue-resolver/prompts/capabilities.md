## Tools you have

**`codemode` — prefer it over a pile of single calls.** Reach for it when a task
is more than a couple of calls: the same lookup across many files, three or more
reads whose output you would filter anyway, a run-probe-assert sequence where a
failure in the middle must stop the rest, or anything whose raw output would flood
the context — call the tool inside the script and return only the answer you need.
Over the output cap the result is truncated and its full log goes to a temp file;
read that file with offset/limit only when the truncated part is what you need.

**Inside the script, run independent calls at the same time.** `Promise.allSettled`
spends the wall-clock of the slowest call, not the sum:

```js
const [tree, hits] = await Promise.allSettled([
  tools.bash({ command: 'ls -la /abs/repo' }),
  tools.bash({ command: 'rg -n signIn /abs/repo/src' }),
]);
```

Chain `await` only where the next call needs the previous answer. A script wrapping
a **single** call pays the sandbox hop and saves no turn — use the plain tool.

**Independent calls belong in one turn even without `codemode`.** Several tool calls
in one message run together; spread over several messages they cost a full
round-trip each. Read three files in one message, not in three.

`codemode`'s sandbox has no timers and no network: network work stays in the
dedicated tool or `bash`, and any pacing wait happens outside the script.

**Every command you run must end.** `curl` gets `-m 5` (`--max-time`); anything
that can sit on an open socket, a log follow or a browser goes behind `timeout 10`.
A call that never returns does not fail — it freezes the run, and a frozen run
delivers nothing.

**A long run is not a background job.** The `bash` tool has no default timeout and
streams output while it runs, so a suite or a build goes in the foreground with a
progress reporter. Background plus `sleep N; tail` is for a process that must
outlive the call — a dev server — not for a command you are waiting on.

**Web search** — the `web-search` MCP server is available in this session. Use it
before guessing: library docs, API signatures, an error message you have not
seen, the convention a framework actually documents. Searching is cheap; a
plausible-but-wrong API in the change is not.
