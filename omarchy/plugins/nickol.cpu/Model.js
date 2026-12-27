// Model.js — pure parsing and formatting for the CPU widget.
//
// No Qt and no shell objects in here on purpose: everything below is checkable
// with node against captured /proc text (test.js), which is the only practical
// way to test something that polls twice a second.
//
// Every parser returns null for a value it cannot read. null means "this
// machine does not report it" and hides the field, rather than showing a
// made-up zero.

var FIELD_MAX = 96
var MAX_CORES = 64

function isNum(v) { return typeof v === "number" && isFinite(v) }
function num(v, fallback) { return isNum(v) ? v : fallback }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }
function clampInt(v, lo, hi, fallback) {
  var n = Math.round(Number(v))
  return isNum(n) ? clamp(n, lo, hi) : fallback
}
function asBool(v, fallback) {
  if (v === true) return true
  if (v === false) return false
  return fallback
}
function normalizeUnit(unit) { return String(unit) === "F" ? "F" : "C" }

function trim(s) { return String(s === null || s === undefined ? "" : s).replace(/^\s+|\s+$/g, "") }

// ---- /proc/stat ---------------------------------------------------------

// Jiffies of one "cpu"/"cpuN" line: user nice system idle iowait irq softirq
// steal. Idle is fields 3 and 4 (iowait counts as not-busy). guest and
// guest_nice (8, 9) are already counted inside user/nice by the kernel, so the
// sum stops before them and adds nothing twice.
function statSums(fields) {
  if (!fields || fields.length < 4) return null
  var total = 0
  for (var i = 0; i < 8 && i < fields.length; i++) {
    var v = toNum(fields[i])
    if (v === null || v < 0) return null
    total += v
  }
  var idle = toNum(fields[3])
  if (fields.length > 4) {
    var w = toNum(fields[4])
    if (w !== null && w > 0) idle += w
  }
  return { busy: total - idle, total: total }
}

// "cpu  ..." plus one line per core. Cores come back sorted by index, so the
// two snapshots the widget compares line up without hunting.
function parseStat(raw) {
  var out = { all: null, cores: [] }
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var f = trim(lines[i]).split(/\s+/)
    if (!/^cpu/.test(f[0])) continue
    var s = statSums(f.slice(1))
    if (!s) continue
    if (f[0] === "cpu") out.all = s
    else if (/^cpu[0-9]+$/.test(f[0]))
      out.cores.push({ index: parseInt(f[0].substring(3), 10), busy: s.busy, total: s.total })
  }
  out.cores.sort(function (a, b) { return a.index - b.index })
  return out
}

// Percent of jiffies spent busy between two samples. null when there is no
// previous sample yet, or when the counters did not move (a core that went
// offline mid-interval would otherwise read as a wild spike).
function usagePercent(prev, cur) {
  if (!prev || !cur || !prev.total || !cur.total) return null
  var dTotal = cur.total - prev.total
  if (!isNum(dTotal) || dTotal <= 0) return null
  return clamp(100 * (cur.busy - prev.busy) / dTotal, 0, 100)
}

function coreUsages(prevCores, curCores) {
  var cur = curCores || []
  var prev = prevCores || []
  var out = []
  for (var i = 0; i < cur.length && i < MAX_CORES; i++) {
    var match = null
    for (var j = 0; j < prev.length; j++) if (prev[j].index === cur[i].index) { match = prev[j]; break }
    out.push(usagePercent(match, cur[i]))
  }
  return out
}

// ---- /proc/loadavg ------------------------------------------------------

// "0.25 0.38 0.33 2/727 36265" — the three averages, then running/total
// tasks. Averages are per core when compared with coreCount, which is what
// makes 6.00 on a 6-core box mean "saturated" and not "idle".
function parseLoadavg(raw) {
  var f = trim(raw || "").split(/\s+/)
  var out = { l1: null, l5: null, l15: null, runnable: null, tasks: null }
  var keys = ["l1", "l5", "l15"]
  for (var i = 0; i < 3; i++) {
    var v = toNum(f[i])
    if (isNum(v) && v >= 0) out[keys[i]] = v
  }
  var slash = String(f[3] || "").split("/")
  var run = toInt(slash[0])
  var tasks = toInt(slash[1])
  if (run !== null) out.runnable = run
  if (tasks !== null) out.tasks = tasks
  return out
}

// Number() would answer 0 for the empty string, and an empty /proc read is "no
// value", never a measured zero.
function toNum(value) {
  var s = trim(value)
  if (s === "") return null
  var v = Number(s)
  return isNum(v) ? v : null
}

function toInt(value) {
  var v = toNum(value)
  return v === null ? null : Math.round(v)
}

// ---- /proc/cpuinfo ------------------------------------------------------

// One "cpu MHz" line per logical core, plus the model name. ARM boards carry
// no "cpu MHz" at all: cores stays empty and the frequency simply has no row.
function parseCpuinfo(raw) {
  var out = { model: "", cores: [] }
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var at = lines[i].indexOf(":")
    if (at < 0) continue
    var key = trim(lines[i].substring(0, at)).toLowerCase()
    var value = trim(lines[i].substring(at + 1))
    if (key === "model name") {
      if (out.model === "") out.model = value.substring(0, FIELD_MAX)
    } else if (key === "cpu mhz" && out.cores.length < MAX_CORES) {
      var mhz = toNum(value)
      out.cores.push(mhz !== null && mhz > 0 ? mhz : null)
    }
  }
  return out
}

// Average, low and high over the numbers in a list; nulls dropped, empty list
// yields all nulls.
function summarize(list) {
  var vals = []
  var src = list || []
  for (var i = 0; i < src.length; i++) if (isNum(src[i])) vals.push(src[i])
  if (vals.length === 0) return { avg: null, min: null, max: null, count: 0 }
  var sum = 0, lo = vals[0], hi = vals[0]
  for (var j = 0; j < vals.length; j++) {
    sum += vals[j]
    if (vals[j] < lo) lo = vals[j]
    if (vals[j] > hi) hi = vals[j]
  }
  return { avg: sum / vals.length, min: lo, max: hi, count: vals.length }
}

// ---- temperature --------------------------------------------------------

// The one-shot probe for a CPU temperature file. hwmon is named by driver, so
// matching on the name file works across vendors; thermal zones are the
// fallback. Fixed string, no interpolation: nothing the user types reaches it.
function tempProbeScript() {
  return [
    "for h in /sys/class/hwmon/hwmon*; do",
    "  n=$(cat \"$h/name\" 2>/dev/null)",
    "  case \"$n\" in",
    "    coretemp|k10temp|zenpower|cpu_thermal|soc_thermal)",
    "      [ -r \"$h/temp1_input\" ] || continue",
    "      printf '%s\\t%s\\t%s\\n' \"$h/temp1_input\" \"$(cat \"$h/temp1_max\" 2>/dev/null)\" \"$(cat \"$h/temp1_crit\" 2>/dev/null)\"",
    "      exit 0",
    "      ;;",
    "  esac",
    "done",
    "for z in /sys/class/thermal/thermal_zone*; do",
    "  n=$(cat \"$z/type\" 2>/dev/null)",
    "  case \"$n\" in",
    "    x86_pkg_temp|cpu-thermal|acpitz|cpu0-thermal)",
    "      [ -r \"$z/temp\" ] || continue",
    "      printf '%s\\t%s\\t%s\\n' \"$z/temp\" \"$(cat \"$z/trip_point_1_temp\" 2>/dev/null)\" \"$(cat \"$z/trip_point_2_temp\" 2>/dev/null)\"",
    "      exit 0",
    "      ;;",
    "  esac",
    "done"
  ].join("\n")
}

// "path<TAB>max<TAB>crit" in millidegrees. Empty output means no sensor this
// machine exposes, and the temperature simply drops out of the widget.
function parseTempProbe(raw) {
  var out = { path: "", maxC: null, critC: null }
  var line = trim(raw || "").split("\n")[0]
  if (line === "") return out
  var f = line.split("\t")
  var path = trim(f[0])
  // Only ever a sysfs path this machine printed, and only ever read back.
  if (path.indexOf("/sys/") !== 0 || path.length > 256) return out
  out.path = path
  var max = milliToC(f[1]), crit = milliToC(f[2])
  out.maxC = max
  out.critC = crit
  return out
}

function milliToC(value) {
  var s = trim(value).replace(/[^0-9-]/g, "")
  if (s === "" || s === "-") return null
  var v = parseInt(s, 10)
  if (!isNum(v) || v < -50000 || v > 200000) return null
  return v / 1000
}

function toUnit(celsius, unit) {
  if (!isNum(celsius)) return null
  return unit === "F" ? celsius * 9 / 5 + 32 : celsius
}

// The other way, for a threshold the user wrote in the display unit: all
// comparing happens against the sensor's own Celsius numbers.
function fromUnit(value, unit) {
  if (!isNum(value)) return null
  return unit === "F" ? (value - 32) * 5 / 9 : value
}

// ---- power --------------------------------------------------------------

// Two shapes of CPU power show up on Linux:
//
//   * a direct power input — k10temp and zenpower report milliwatts, and the
//     number is read as it stands;
//   * a RAPL energy counter — Intel, and amd-rapl on newer AMD, report
//     microjoules burned since boot, so watts are that counter's slope.
//
// Both are probed with `-r`, not `-e`: the energy counter is root-only (0400)
// on a good number of distros, and a widget that cannot read it should say so
// once rather than show a field it can never fill.
function powerProbeScript() {
  return [
    "hw=''",
    "locked=''",
    "for h in /sys/class/hwmon/hwmon*; do",
    "  n=$(cat \"$h/name\" 2>/dev/null)",
    "  case \"$n\" in",
    "    k10temp|zenpower|coretemp|cpu_thermal|soc_thermal)",
    "      for p in \"$h/power1_average\" \"$h/power1_input\" \"$h/power2_input\"; do",
    "        [ -r \"$p\" ] || continue",
    "        printf 'power\\t%s\\tmw\\t0\\n' \"$p\"",
    "        hw=1",
    "        break",
    "      done",
    "      ;;",
    "  esac",
    "  [ -n \"$hw\" ] && break",
    "done",
    "[ -n \"$hw\" ] && exit 0",
    // Package domain first: it is the chip. `core` alone is a fallback, and
    // dram, uncore and platform are something else than what is asked for.
    "for want in 'package-*' 'core'; do",
    "  for d in /sys/class/powercap/*/; do",
    "    n=$(cat \"$d/name\" 2>/dev/null)",
    "    case \"$n\" in $want) ;; *) continue ;; esac",
    "    e=\"${d}energy_uj\"",
    "    if [ -r \"$e\" ]; then",
    "      printf 'power\\t%s\\tuj\\t%s\\n' \"$e\" \"$(cat \"${d}max_energy_range_uj\" 2>/dev/null)\"",
    // PL1, the sustained ceiling, when the board bothers to state one.
    "      c=$(cat \"${d}constraint_0_name\" 2>/dev/null)",
    "      if [ \"$c\" = 'long_term' ]; then",
    "        v=$(cat \"${d}constraint_0_power_limit_uw\" 2>/dev/null)",
    "        [ \"$v\" -gt 0 ] 2>/dev/null && printf 'limit\\t%s\\n' \"$v\"",
    "      fi",
    "      exit 0",
    "    fi",
    // Present but unreadable is worth reporting: the widget can then say why
    // there is no wattage instead of being silently short one field.
    "    [ -e \"$e\" ] && [ -z \"$locked\" ] && locked=\"$e\"",
    "  done",
    "done",
    "[ -n \"$locked\" ] && printf 'locked\\t%s\\n' \"$locked\"",
    "exit 0"
  ].join("\n")
}

// Prefixed tab-separated lines: `power<TAB>path<TAB>uj|mw<TAB>max_uj`,
// `limit<TAB>microwatts`, `locked<TAB>path`.
function parsePowerProbe(raw) {
  var out = { path: "", unit: "", maxUj: null, limitW: null, lockedPath: "" }
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var f = trim(lines[i]).split("\t")
    var value = trim(f[1] || "")
    if (f[0] === "power" && out.path === "") {
      if (value.indexOf("/sys/") !== 0 || value.length > 256) continue
      if (f[2] !== "uj" && f[2] !== "mw") continue
      out.path = value
      out.unit = f[2]
      var max = toNum(f[3])
      if (max !== null && max > 0) out.maxUj = max
    } else if (f[0] === "limit" && out.limitW === null) {
      // A board that answers with its largest representable number (4095 W
      // here) is answering nothing, so the ceiling has a sane span of its own.
      var uw = toNum(value)
      if (uw === null) continue
      var w = uw / 1000000
      if (w >= 1 && w <= 1500) out.limitW = w
    } else if (f[0] === "locked" && out.lockedPath === "") {
      if (value.indexOf("/sys/") === 0 && value.length <= 256) out.lockedPath = value
    }
  }
  return out
}

// Append one [ms, microjoules] reading, keeping the last `windowMs` of them.
// A window of seconds rather than one tick matters: the counter moves in coarse
// steps, so a slope taken over 500ms climbs in stairs instead of a number.
function pushEnergy(samples, atMs, value, windowMs) {
  var out = (samples || []).slice()
  var t = toNum(atMs)
  var e = toNum(value)
  if (t === null || e === null || e < 0) return out
  // A wall clock that went backwards (an NTP step) would poison the slope.
  if (out.length > 0 && t <= out[out.length - 1][0]) return out
  out.push([t, e])
  var span = clampInt(windowMs, 500, 30000, 2000)
  while (out.length > 1 && out[0][0] < t - span) out.shift()
  while (out.length > 128) out.shift()
  return out
}

// Watts over the retained window: the difference of the oldest and the newest
// counter, over the time between them. A counter that went backwards wrapped at
// its domain's own range; without that range there is no honest answer.
function wattsFromEnergy(samples, maxUj) {
  var list = samples || []
  if (list.length < 2) return null
  var first = list[0], last = list[list.length - 1]
  var dt = toNum(last[0]) - toNum(first[0])
  if (!isNum(dt) || dt < 100) return null
  var de = toNum(last[1]) - toNum(first[1])
  if (!isNum(de)) return null
  if (de < 0) {
    var range = toNum(maxUj)
    if (range === null) return null
    de += range
  }
  // microjoules over milliseconds: 1e-6 J per 1e-3 s is 1e-3 W.
  return clamp(de / dt / 1000, 0, 5000)
}

function milliToW(value) {
  var s = trim(value).replace(/[^0-9.-]/g, "")
  if (s === "" || s === "-" || s === ".") return null
  var v = Number(s)
  if (!isNum(v) || v < 0 || v > 1e7) return null
  return v / 1000
}

// ---- history ------------------------------------------------------------

// Append one sample, keep the last `size`. Returns a new array so QML bindings
// actually fire; a mutated one would not.
function pushHistory(history, value, size) {
  var out = (history || []).slice()
  out.push(clamp(num(value, 0), 0, 100))
  var cap = clampInt(size, 2, 600, 60)
  while (out.length > cap) out.shift()
  return out
}

// ---- tiering ------------------------------------------------------------

// 0 = calm, 1 = past the warning mark, 2 = past the alert mark. Both marks are
// "from this value up"; 0 disables a band.
function tier(value, warnFrom, alertFrom) {
  if (!isNum(value)) return 0
  if (isNum(alertFrom) && alertFrom > 0 && value >= alertFrom) return 2
  if (isNum(warnFrom) && warnFrom > 0 && value >= warnFrom) return 1
  return 0
}

// ---- text ---------------------------------------------------------------

// Bar pill text: only the parts that are present, in the order given.
function barText(parts) {
  var out = []
  for (var i = 0; i < parts.length; i++) if (trim(parts[i]) !== "") out.push(parts[i])
  return out.join(" ")
}

// The parts joined for the width reserve: the widest the pill can get with the
// current configuration, so the bar does not fidget as digits come and go.
function widestText(parts) {
  var out = []
  for (var i = 0; i < parts.length; i++) if (parts[i] !== null && parts[i] !== undefined && parts[i] !== "") out.push(parts[i])
  return out.join(" ")
}

function padRight(s, w) {
  var out = String(s)
  while (out.length < w) out += " "
  return out
}

// Title line, then one aligned "label   value" line per row. Rows with no
// value are dropped, so a machine that reports no temperature has no line for
// it rather than a dash. Trailing padding is non-breaking: Qt trims ordinary
// trailing spaces, which would re-centre every line of the tooltip.
function tooltip(title, rows) {
  var list = (rows || []).filter(function (r) {
    return r && trim(r[1]) !== ""
  })
  var w = 0
  for (var i = 0; i < list.length; i++) w = Math.max(w, String(list[i][0]).length)
  var out = [String(title)]
  for (var j = 0; j < list.length; j++)
    out.push(padRight(list[j][0], w) + "   " + String(list[j][1]))
  var line = 0
  for (var k = 0; k < out.length; k++) line = Math.max(line, out[k].length)
  for (var n = 0; n < out.length; n++) {
    while (out[n].length < line) out[n] += "\u00a0"
  }
  return out.join("\n")
}

// "Intel Core i5-9600K" kept short enough for a panel header.
function shortModel(name) {
  var s = trim(name)
  s = s.replace(/\(R\)/gi, "").replace(/\(TM\)/gi, "")
  s = s.replace(/\s{2,}/g, " ")
  return s.substring(0, FIELD_MAX)
}

// MHz → GHz text. `decimals` is applied by the caller's locale-aware number
// formatter, so this only does the unit.
function mhzToGhz(mhz) { return isNum(mhz) ? mhz / 1000 : null }

// Watts. The pill takes the short form, without the space, as the GPU widget
// does; a whole number is all a watt-meter this coarse can claim.
function watts(v) { return isNum(v) ? Math.round(v) + " W" : "" }
function wattsShort(v) { return isNum(v) ? Math.round(v) + "W" : "" }
