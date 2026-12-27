// Pure helpers for the Inference plugin: state derivation and formatting.
// No Qt objects in here, so the logic stays testable with plain node.

var NAME_MAX = 48
var BAR_NAME_MAX = 12

function capText(value, limit) {
  if (typeof value !== "string") return ""
  var s = value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim()
  var max = limit || NAME_MAX
  return s.length > max ? s.substring(0, max - 1) + "\u2026" : s
}

function numOf(value) {
  if (value === null || value === undefined || value === "") return null
  var n = Number(value)
  return isFinite(n) ? n : null
}

// "home_agent (Qwen3.8-27B)" -> "home_agent"; keeps the alias a person typed.
function shortModel(name) {
  var s = capText(name, NAME_MAX)
  var cut = s.indexOf(" (")
  if (cut > 0) s = s.substring(0, cut)
  if (s.length > BAR_NAME_MAX) s = s.substring(0, BAR_NAME_MAX - 1) + "\u2026"
  return s
}

// One of: stopped | starting | waking | ready | generating | failed
//
// Liveness comes from the endpoint, not from the unit.  `model router start`
// detaches with `setsid nohup` and the CLI remembers the pid in
// logs/router.pid, so a router started from a terminal answers on the port
// while systemd still says the unit is inactive - which used to render a card
// reading "stopped" above a loaded model.  The unit only decides *who manages
// it*, never *whether it runs*.
function stateOf(s) {
  if (!s) return "stopped"
  if (s.active === "failed" && s.healthy !== true) return "failed"
  if (s.healthy === true) {
    var res = s.resident || []
    var age = numOf(s.logAgeS)
    if (res.length > 0 && age !== null && age <= 3) return "generating"
    return "ready"
  }
  if (s.active === "activating" || s.active === "reloading" || s.sub === "start"
      || s.sub === "start-pre" || s.sub === "start-post" || s.sub === "signal") return "starting"
  if (s.active !== "active") return "stopped"
  return "waking"
}

// The router runs, but not under the unit this widget controls, so
// `systemctl` would report success and free nothing.
function unmanaged(s) {
  return !!s && s.healthy === true && s.managed === false
}

function busyNow(s) {
  return stateOf(s) === "generating"
}

// The pill. Numbers only where they change fast; a name where they don't.
function barText(s, opts) {
  opts = opts || {}
  var st = stateOf(s)
  // A warning mark in front of everything, because "ready" is only half the
  // story when the process is outside the unit the buttons talk to.
  var mark = unmanaged(s) ? "\u26a0 " : ""
  if (st === "stopped") return "off"
  if (st === "failed") return "err"
  if (st === "starting") return "\u22ee"
  if (st === "waking") return "\u22cf"
  if (st === "generating" && opts.showThroughput !== false) {
    var t = numOf(s.tokS)
    if (t !== null && t > 0) return mark + String(Math.round(t)) + " t/s"
  }
  if (opts.showModel !== false && s.resident && s.resident.length > 0)
    return mark + shortModel(s.resident[0])
  return mark + "on"
}

// Widest string the pill can hold for the current configuration, so the bar
// does not jitter as digits come and go.
function barWidest(opts) {
  opts = opts || {}
  if (opts.showThroughput !== false) return "\u26a0 999 t/s"
  if (opts.showModel !== false) return "\u26a0 wwwwwwwwwww\u2026"
  return "err"
}

function speedText(v) {
  var n = numOf(v)
  if (n === null) return null
  return n >= 100 ? String(Math.round(n)) : n.toFixed(1)
}

function uptimeText(sec) {
  var s = numOf(sec)
  if (s === null || s < 0) return null
  if (s < 60) return Math.round(s) + "s"
  var m = Math.floor(s / 60)
  if (m < 60) return m + "m"
  var h = Math.floor(m / 60)
  if (h < 48) return h + "h " + String(m % 60).padStart(2, "0") + "m"
  return Math.floor(h / 24) + "d " + (h % 24) + "h"
}

function mib(v) {
  var n = numOf(v)
  return n === null ? null : Math.round(n) + " MiB"
}

function watts(v) {
  var n = numOf(v)
  return n === null ? null : n.toFixed(1) + " W"
}

function celsius(v) {
  var n = numOf(v)
  return n === null ? null : Math.round(n) + "\u00b0"
}

function percent(v) {
  var n = numOf(v)
  return n === null ? null : Math.round(n) + "%"
}
