# nickol.inference

Bar widget for the local llama.cpp router in `~/models` (port 18080).

Shows the router's live state in the pill and, in the card, the resident model,
prompt/generation throughput, VRAM and GPU readings, uptime, and the configured
models with a dot on the ones actually loaded. Buttons run the same actions the
Omarchy menu does: start, stop, restart, plus `inference status` /
`inference log` in a floating terminal.

## Files

| file | role |
|---|---|
| `BarWidget.qml` | manifest entry point: the pill, the panel host, the IPC target |
| `Panel.qml` | all state, the poll timers, the card |
| `ActionButton.qml` | labelled button for the card's action rows |
| `bin/inference-status` | one JSON line per poll; localhost + `systemctl --user` + `nvidia-smi` only, hard timeouts, nothing privileged |
| `Model.js` | pure state/format helpers, testable with plain node |
| `i18n/en.json`, `i18n/ru.json` | UI strings (the shell falls back to `en`, then to the key) |

## Data sources

- `systemctl --user show llama-router` → `ActiveState`, `SubState`,
  `UnitFileState`, `MainPID`.
- `ss -ltnp`, `logs/router.pid`, `/proc/<pid>/cgroup` → who really owns :18080 and
  whether that process belongs to the unit. `bin/model` starts the daemon with
  `setsid nohup` and tracks it in the pidfile, so it can be running with the unit
  inactive; uptime then comes from `/proc/<pid>/stat`, not from the unit.
- `GET /health`, `GET /v1/models` (Bearer key from `API_KEY` / `ROUTER_KEY`,
  default `sk-local`) → reachable, configured models, which one is resident.
- `GET /metrics?model=<resident>` → absolute token counters, diffed against the
  previous sample in `$XDG_RUNTIME_DIR/nickol-inference-widget.state` to get a
  real tokens-per-second rate.
- `~/models/logs/router.log` → last `print_timing` prompt/eval speeds when no
  model is loaded, plus the log's age as a "how recently did it work" signal.
- `nvidia-smi` → VRAM, utilisation, power, temperature, SM clock.

## State model

`stateOf()` is liveness-first: an endpoint that answers wins over a unit that does
not know about the process, otherwise the card said "stopped" above a loaded model.
`stopped | starting | waking | ready | generating | failed` come from `/v1/models`
plus the unit's transient states; the management question is a separate flag
(`unmanaged`), shown as a `⚠` in the pill and as the "Process owner" row.

## Actions

While the daemon is managed, lifecycle actions run `systemctl --user <verb>
llama-router`. When it is not (`managed=false`), they run
`~/models/bin/model router <verb>` instead: `systemctl stop` would report success
and leave the process holding the port and ~11 GB of VRAM.

## IPC

```
omarchy-shell nickol.inference toggle|open|close|refresh
omarchy-shell nickol.inference start|stop|restart
omarchy-shell nickol.inference status|log
```

## Settings (bar widget settings, `shell.json`)

`pollIntervalMs` (open), `idlePollIntervalMs` (closed), `showIcon`, `showModel`,
`showThroughput`, `hideWhenStopped`.

## Notes

- `omarchy agent look plugin .` reports `Unable to assign [undefined] to QColor`
  for `bar.urgent` / `bar.barForeground`; the installed `dansmith888.gpu` plugin
  reports the same lines, because the offscreen harness mounts no real bar.
- The router unit is `linked`, not `enabled`: it does not start at login, this
  widget (or the menu, or `systemctl --user start llama-router`) starts it.
