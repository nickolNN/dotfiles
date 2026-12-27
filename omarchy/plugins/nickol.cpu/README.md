# CPU

Bar widget for the Omarchy shell: CPU load, clock and package temperature in
the top bar, refreshed every 0.5 s.

```
󰻠 12% 4.2GHz 48°
```

- **Load** — percent of jiffies spent busy over the last interval, from the
  difference between two reads of `/proc/stat`. Load averages are in the tooltip
  and the card, since a single number says nothing about what ran a minute ago.
- **Clock** — the average of the per-core clocks from `/proc/cpuinfo`, in GHz.
- **Temperature** — the package reading of the CPU's own sensor (`coretemp`,
  `k10temp`, `zenpower`, `cpu_thermal`, or the matching thermal zone). The hwmon
  index moves between boots, so the path is resolved once at startup instead of
  being guessed.
- **Power** — watts drawn by the package: a direct power sensor where one exists
  (`k10temp`, `zenpower`), otherwise the slope of the RAPL energy counter over
  the last two seconds. The card also shows PL1, the sustained ceiling, when the
  board states one.

  Most distros ship `/sys/class/powercap/*/energy_uj` mode `0400`, owner root, so
  on those the field stays out until it is made readable — the card row then
  says *counter not readable* rather than disappearing without a word:

  ```sh
  echo 'SUBSYSTEM=="powercap", ATTR{name}=="package-*", MODE="0444"' \
    | sudo tee /etc/udev/rules.d/99-omarchy-cpu-power.rules
  sudo udevadm control --reload && sudo udevadm trigger --subsystem-match=powercap
  ```

  The widget re-probes on its own every twenty seconds while the counter is
  locked, so the wattage appears once the rule is in — no restart needed.

## Interaction

| | |
| --- | --- |
| Left click | Card: per-core load, clock range, throttle limits, governor, tasks, recent history |
| Middle click | `btop`, focusing an existing window |
| Right click | Resample now |

`omarchy-shell shell toggle nickol.cpu` summons the card from a hotkey;
`omarchy-shell nickol.cpu status` prints the live readings as JSON.

## Implementation

Polling is `FileView.reload()` on a `Timer`, not a spawned command: at 500 ms a
Process costs a fork and an exec twice a second forever, while a reload costs an
open and a read. Reads are synchronous (`blockAllReads`) so a sample is always
the file as of this tick, the way `Commons/WatchedFile.qml` works.

The pill reserves the width of the widest reading its configuration can produce,
so two updates a second never shake the widgets beside it. The reserve is the
widest a field gets in practice (`99%`, `9,9GHz`, `99°`), not the theoretical
maximum: `100%` and `10.0GHz` would hold a dead gap in the bar for numbers no
machine reaches. Side padding is 3 px rather than the shell's 8.5, since the
reserve already keeps that edge still.

The pill's color is the bar's own text color pushed away from the bar's own
background — brighter over a dark bar, darker over a bright one — so the digits
stay the most legible thing on the strip. Secondary labels are a darkened shade
of the popup text color, as the shell does for its own; the theme's `muted` is a
surface gray (#333333 here, 1.6:1 on the card) and unusable as text.

The card's bars are slots rather than samples: their delegates survive a tick and
animate to a new height instead of being thrown away and rebuilt twice a second.

`Model.js` is free of Qt on purpose — `node test.js` checks the parsers against
captured `/proc` text.

## Settings

`pollIntervalMs` (250–60000, default 500), `showIcon`, `showLoad`,
`showFrequency`, `showPower`, `showTemperature`, `horizontalMargin` (0–12, the
widget's side padding in the bar, default 3), `temperatureUnit` (`C`/`F`),
`loadWarnFrom`, `loadAlertFrom`, `tempWarnFrom`, `tempAlertFrom`,
`historySamples`.

```
omarchy bar set nickol.cpu pollIntervalMs 1000
omarchy bar set nickol.cpu showFrequency false
omarchy bar set nickol.cpu horizontalMargin 6
```

## Files

| | |
| --- | --- |
| `BarWidget.qml` | The pill, the card, the settings, the IPC target |
| `Stats.qml` | The only reader of `/proc` and `/sys`, and the sampler |
| `Model.js` | Pure parsing and formatting |
| `test.js` | Node checks for `Model.js` |
| `i18n/` | `en.json`, `ru.json` |
