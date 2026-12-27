# Memory

Bar widget for the Omarchy shell: RAM and swap in the top bar, the whole
picture in the card, refreshed every 5 s.

```
5.7/0G
```

RAM used, then swap used, in gigabytes, one unit for both. `showIcon` puts a
memory glyph in front of it, `pillContent` switches the reading to
`5.7/31.3GB 0/39.3GB` or `18%/0%`.

- **RAM** — `MemTotal - MemAvailable` from `/proc/meminfo`, the number `free`
  and btop show and the one that means "memory a program would have to be given
  back". On a kernel too old to report `MemAvailable` it falls back to
  `total - free - buffers - cache - reclaimable`.
- **Swap** — used, from the same file, with the per-device split from
  `/proc/swaps` in the card. The part after the slash drops out entirely on a
  machine with no swap configured.
- The pill goes amber/red on the worst of three bands: RAM taken, swap taken,
  and PSI — tasks actually stalled on memory. The first two are usually
  harmless, the third is the one you feel, so it gets a band of its own.

## Interaction

| | |
| --- | --- |
| Left click | Card: memory breakdown, swap devices and priorities, swap I/O, zram compression, PSI stalls, history |
| Middle click | `btop`, focusing an existing window |
| Right click | Resample now |

`omarchy-shell shell toggle nickol.memory` summons the card from a hotkey;
`omarchy-shell nickol.memory status` prints the live readings as JSON and
`… nickol.memory text` prints the pill, its width reserve and the tooltip.

## What the card adds

| | |
| --- | --- |
| RAM bar + history | Percent used now, and the last 10 minutes as bars — swap drawn behind it in amber, since RAM use alone does not say whether the box is paging |
| Breakdown | Available, free, cache + buffers, anonymous, file-backed, shared (tmpfs), dirty, kernel stack, page tables, vmalloc, HugeTLB, committed against the commit limit |
| Swap | Occupied, live KiB/s in and out, totals since boot, alloc stalls, OOM kills |
| Devices | One row per `/proc/swaps` entry with its own fill bar, size and priority — zram (prio 100) takes the traffic long before a swapfile (prio 0) |
| Zram | Compressed size against the original, with the ratio |
| Pressure | `some` and `full` stalls for memory and I/O over the 10 s, 60 s and 300 s windows |

Zero rows that have nothing to say: a machine with no HugeTLB has no HugeTLB
line, not a `0 KB` line.

## Implementation

Polling is `FileView.reload()` on a `Timer`, not a spawned command: a Process
costs a fork and an exec on every tick forever, while a reload costs an open and
a read. Reads are synchronous (`blockAllReads`) so a sample is always the file as
of this tick, the way `Commons/WatchedFile.qml` works. `/proc` and `/sys` only —
no command is built from anything the files contain, and the single command the
plugin runs is a fixed `getconf PAGESIZE` at startup, needed because
`/proc/vmstat` counts swapped *pages* and 4 KiB is not the page size everywhere.

Swap rates are measured over the real elapsed time between two samples, not the
configured interval: a tick the shell was busy still reports the window it
actually covered.

The pill takes the room its numbers actually use, plus one character, and lets
the bar stretch when a reading gains a place value or a decimal — rather than
reserving the widest string the machine could ever show, which sat there as dead
space all day. Widgets to its right shift a little as memory moves: that is the
trade, and the point of asking for a compact reading.

The pill's color is the bar's own text color pushed away from the bar's own
background — brighter over a dark bar, darker over a bright one — so the digits
stay the most legible thing on the strip. Secondary labels are a darkened shade
of the popup text color, as the shell does for its own; the theme's `muted` is a
surface gray and unusable as text.

`/proc` reports KiB. The widget labels the numbers GB, which is what every bar
widget and btop do; the values themselves are the binary gigabytes of 1024 KiB.

`Model.js` is free of Qt on purpose — `node test.js` checks the parsers against
captured `/proc` text, including the shapes a machine without `MemAvailable`,
without swap, without PSI or without zram produces.

## Settings

`pollIntervalMs` (500–60000, default 5000), `showIcon`, `showSwap`,
`pillContent` (`used`/`usedTotal`/`percent`), `ramWarnFrom`, `ramAlertFrom`,
`swapWarnFrom`, `swapAlertFrom`, `pressureWarnFrom`, `pressureAlertFrom`,
`historySamples`.

```
omarchy bar set nickol.memory pollIntervalMs 2000
omarchy bar set nickol.memory pillContent usedTotal
omarchy bar set nickol.memory showIcon true
```

## Files

| | |
| --- | --- |
| `BarWidget.qml` | The pill, the card, the settings, the IPC target |
| `Stats.qml` | The only reader of `/proc` and `/sys`, and the sampler |
| `Model.js` | Pure parsing and formatting |
| `test.js` | Node checks for `Model.js` |
| `i18n/` | `en.json`, `ru.json` |
