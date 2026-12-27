// Model.js — pure parsing and formatting for the RAM/SWAP widget.
//
// No Qt and no shell objects in here on purpose: everything below is checkable
// with node against captured /proc text (test.js), which is the only practical
// way to test something that polls on a timer.
//
// Every parser returns null for a value it cannot read. null means "this
// machine does not report it" and hides the field, rather than showing a
// made-up zero.
//
// Sizes are kept in KiB end to end — that is the unit /proc uses — and only
// become GiB text at the last moment, so no rounding compounds.

var MAX_SWAP_DEVICES = 16
var MAX_NAME = 64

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
function trim(s) { return String(s === null || s === undefined ? "" : s).replace(/^\s+|\s+$/g, "") }

// Number() answers 0 for the empty string, and an empty /proc read is "no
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

// Bar field modes: how much of one reading goes into the pill.
function normalizeMode(mode) {
  var m = trim(mode).toLowerCase()
  if (m === "used") return "used"
  if (m === "percent") return "percent"
  return "usedTotal"
}

// ---- /proc/meminfo ----------------------------------------------------

// "MemTotal:  32791172 kB" — only the keys we show are kept, so a kernel that
// adds fields cannot grow the object. Values stay in KiB.
var MEM_KEYS = {
  "memtotal": "memTotal",
  "memfree": "memFree",
  "memavailable": "memAvailable",
  "buffers": "buffers",
  "cached": "cached",
  "sreclaimable": "sReclaimable",
  "swapcached": "swapCached",
  "swaptotal": "swapTotal",
  "swapfree": "swapFree",
  "shmem": "shmem",
  "dirty": "dirty",
  "writeback": "writeback",
  "anonpages": "anonPages",
  "activefile": "activeFile",
  "inactivefile": "inactiveFile",
  "filepages": "filePages",
  "kernelstack": "kernelStack",
  "pagetables": "pageTables",
  "committerlimit": "commitLimit",
  "committed_as": "committedAs",
  "vmallocused": "vmallocUsed",
  "shmemhugepages": "shmemHuge",
  "filehugepages": "fileHuge",
  "anonhugepages": "anonHuge",
  "hugetlb": "hugetlb"
}

// Two spellings live in the file: "CommitLimit" and "Committed_AS", and the LRU
// lists are written "Active(file)".
function memKey(label) {
  var k = trim(label).toLowerCase().replace(/[_()\s]/g, "")
  if (k === "commitlimit") return "commitLimit"
  if (k === "committedas") return "committedAs"
  return MEM_KEYS[k] || ""
}

function parseMeminfo(raw) {
  var out = {}
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var at = lines[i].indexOf(":")
    if (at < 0) continue
    var key = memKey(lines[i].substring(0, at))
    if (key === "") continue
    var rest = trim(lines[i].substring(at + 1)).split(/\s+/)
    var v = toNum(rest[0])
    if (v !== null && v >= 0) out[key] = v
  }
  return out
}

// Derived picture of one snapshot.
//
// "Used" is MemTotal - MemAvailable, which is what `free` and btop show and
// what a human means: pages a running program would have to be given up for.
// MemTotal - MemFree - Buffers - Cached - SReclaimable is the same number on
// kernels too old to report MemAvailable.
function memSummary(info) {
  var m = info || {}
  var total = num(m.memTotal, 0)
  var free = num(m.memFree, 0)
  if (total <= 0) return null

  var used = null
  if (isNum(m.memAvailable)) used = total - m.memAvailable
  else {
    var cached = num(m.cached, 0) + num(m.buffers, 0) + num(m.sReclaimable, 0)
    used = total - free - cached
  }

  return {
    totalKb: total,
    usedKb: clamp(used, 0, total),
    freeKb: free,
    availKb: isNum(m.memAvailable) ? m.memAvailable : null,
    // Buffers + page cache + dentries/inodes the slab can still hand back.
    reclaimKb: num(m.buffers, 0) + num(m.cached, 0) + num(m.sReclaimable, 0),
    sharedKb: num(m.shmem, 0),
    dirtyKb: num(m.dirty, 0) + num(m.writeback, 0),
    anonKb: isNum(m.anonPages) ? m.anonPages : null,
    // There is no "file-backed total" field in /proc/meminfo; the two LRU lists
    // are what the kernel counts as page cache it can drop.
    fileKb: isNum(m.activeFile) && isNum(m.inactiveFile)
      ? m.activeFile + m.inactiveFile
      : (isNum(m.filePages) ? m.filePages : null),
    kernelStackKb: num(m.kernelStack, 0),
    pageTablesKb: num(m.pageTables, 0),
    vmallocKb: num(m.vmallocUsed, 0),
    hugetlbKb: num(m.hugetlb, 0),
    committedKb: isNum(m.committedAs) ? m.committedAs : null,
    commitLimitKb: isNum(m.commitLimit) ? m.commitLimit : null,
    swapTotalKb: isNum(m.swapTotal) ? m.swapTotal : 0,
    swapFreeKb: isNum(m.swapFree) ? m.swapFree : 0,
    swapCachedKb: num(m.swapCached, 0)
  }
}

// null total means "nothing to divide by", not "0 %".
function percentOf(used, total) {
  if (!isNum(used) || !isNum(total) || total <= 0) return null
  return clamp(100 * used / total, 0, 100)
}

// ---- /proc/swaps ------------------------------------------------------

// Filename  Type  Size  Used  Priority — all KiB. Priorities decide which
// device fills first: the kernel uses the highest one, so zram (100) takes the
// traffic long before a swapfile (0).
function parseSwaps(raw) {
  var out = { devices: [], totalKb: 0, usedKb: 0 }
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i])
    if (line === "" || /^Filename/i.test(line)) continue
    var f = line.split(/\s+/)
    var name = trim(f[0]).substring(0, MAX_NAME)
    if (name === "" || name.indexOf("/") !== 0) continue
    var size = toNum(f[2])
    var used = toNum(f[3])
    if (size === null || size < 0) continue
    var prio = toInt(f[4])
    out.devices.push({
      name: name,
      type: trim(f[1]).substring(0, 16) || "unknown",
      sizeKb: size,
      usedKb: clamp(num(used, 0), 0, size),
      priority: prio === null ? 0 : prio
    })
    out.totalKb += size
    out.usedKb += clamp(num(used, 0), 0, size)
    if (out.devices.length >= MAX_SWAP_DEVICES) break
  }
  return out
}

// ---- /proc/vmstat -----------------------------------------------------

// pswpin / pswpout are pages moved since boot; oom_kill counts processes the
// kernel killed for memory. Kept raw (pages, count) — the caller knows the
// page size.
function parseVmstat(raw) {
  var out = { pswpin: null, pswpout: null, oomKill: null, allocstall: null }
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    pair(lines[i], function (key, value) {
      if (key === "pswpin") out.pswpin = value
      else if (key === "pswpout") out.pswpout = value
      else if (key === "oom_kill") out.oomKill = value
      else if (key.indexOf("allocstall") === 0) {
        // One counter per zone and node; together they are the times an
        // allocation had to wait for memory.
        out.allocstall = num(out.allocstall, 0) + value
      }
    })
  }
  return out
}

// One "key value" line of /proc/vmstat.
function pair(line, cb) {
  var s = trim(line)
  var gap = s.indexOf(" ")
  if (gap < 0) return
  var v = toNum(s.substring(gap + 1))
  if (v !== null) cb(s.substring(0, gap), v)
}

// KiB/s of swap traffic between two samples. null before the second one, and
// null when the counters went backwards (a container restart, say) instead of
// reporting a huge negative rate.
function swapRates(prev, cur, elapsedMs, pageSizeKb) {
  if (!prev || !cur || !isNum(elapsedMs) || elapsedMs <= 0) return null
  var page = isNum(pageSizeKb) && pageSizeKb > 0 ? pageSizeKb : 4
  var din = cur.pswpin - prev.pswpin
  var dout = cur.pswpout - prev.pswpout
  if (!isNum(din) || !isNum(dout) || din < 0 || dout < 0) return null
  var seconds = elapsedMs / 1000
  return {
    inKb: din * page / seconds,
    outKb: dout * page / seconds,
    totalInKb: cur.pswpin * page,
    totalOutKb: cur.pswpout * page
  }
}

// ---- /proc/pressure/* -------------------------------------------------

// "some avg10=0.00 avg60=0.00 avg300=0.00 total=4375" — percent of time in
// which at least one task was stalled on memory, and the full variant for all
// tasks. Absent entirely on kernels without PSI, which drops the row.
function parsePressure(raw) {
  var out = { some: null, full: null }
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var f = trim(lines[i]).split(/\s+/)
    var kind = f[0]
    if (kind !== "some" && kind !== "full") continue
    var row = { avg10: null, avg60: null, avg300: null, total: null }
    for (var j = 1; j < f.length; j++) {
      var kv = f[j].split("=")
      var v = toNum(kv[1])
      if (v === null) continue
      if (kv[0] === "avg10") row.avg10 = v
      else if (kv[0] === "avg60") row.avg60 = v
      else if (kv[0] === "avg300") row.avg300 = v
      else if (kv[0] === "total") row.total = v
    }
    out[kind] = row
  }
  return out
}

// ---- zram -------------------------------------------------------------

// /sys/block/zram0/mm_stat: orig_data_size same_mem_size mem_limit mem_used
// max_used ... in bytes. orig vs mem_used is what makes zram worth having:
// the section of RAM it holds is bigger than the RAM it costs.
function parseZramStat(raw) {
  var f = trim(raw || "").split(/\s+/)
  if (f.length < 5) return null
  var orig = toNum(f[0]), same = toNum(f[1]), limit = toNum(f[2]), used = toNum(f[3]), max = toNum(f[4])
  if (orig === null || orig < 0) return null
  return {
    origKb: orig / 1024,
    sameKb: num(same, 0) / 1024,
    limitKb: num(limit, 0) / 1024,
    usedKb: num(used, 0) / 1024,
    maxKb: num(max, 0) / 1024
  }
}

// "3.1x", or null when there is nothing compressed yet — a ratio of 0/0 is not
// a ratio of 0.
function compressionRatio(origKb, compKb) {
  if (!isNum(origKb) || !isNum(compKb) || origKb <= 0 || compKb <= 0) return null
  return origKb / compKb
}

// ---- sizes ------------------------------------------------------------

var KB_PER_GB = 1024 * 1024

function kbToGb(kb) { return isNum(kb) ? kb / KB_PER_GB : null }

// Sizes in the pill carry at most one decimal, and a zero fraction is dropped:
// "5.7" and "0", never "0.0". A reading then costs the bar exactly as much
// room as it has digits, plus the headroom the widget asks for.

// formatNumber gives "5,7" / "0,0"; this removes the trailing zero fraction in
// whatever separator the locale uses.
function trimZeroFraction(text, decimal) {
  var s = String(text)
  var sep = decimal && decimal !== "" ? decimal : "."
  var tail = sep + "0"
  if (s.length > tail.length && s.substring(s.length - tail.length) === tail)
    return s.substring(0, s.length - tail.length)
  return s
}

// Bytes that are usually tiny (swap traffic, dirty pages, kernel stacks) still
// want a unit, and 13 MB reads better than 0.01 GB.
function kbTextValue(kb) {
  if (!isNum(kb) || kb < 0) return null
  if (kb < 1024) return { value: Math.round(kb), unit: "KB", decimals: 0 }
  if (kb < 1024 * 1024) return { value: kb / 1024, unit: "MB", decimals: 0 }
  return { value: kb / KB_PER_GB, unit: "GB", decimals: 1 }
}

// ---- history ----------------------------------------------------------

// Append one sample, keep the last `size`. Returns a new array so QML bindings
// actually fire; a mutated one would not.
function pushHistory(history, value, size) {
  var out = (history || []).slice()
  out.push(clamp(num(value, 0), 0, 100))
  var cap = clampInt(size, 2, 600, 60)
  while (out.length > cap) out.shift()
  return out
}

// ---- tiering ----------------------------------------------------------

// 0 = calm, 1 = past the warning mark, 2 = past the alert mark. Both marks are
// "from this value up"; 0 disables a band.
function tier(value, warnFrom, alertFrom) {
  if (!isNum(value)) return 0
  if (isNum(alertFrom) && alertFrom > 0 && value >= alertFrom) return 2
  if (isNum(warnFrom) && warnFrom > 0 && value >= warnFrom) return 1
  return 0
}

// ---- text -------------------------------------------------------------

// Bar pill text: only the parts that are present, in the order given.
function barText(parts) {
  var out = []
  for (var i = 0; i < parts.length; i++) if (trim(parts[i]) !== "") out.push(parts[i])
  return out.join(" ")
}

function padRight(s, w) {
  var out = String(s)
  while (out.length < w) out += " "
  return out
}

// Title line, then one aligned "label   value" line per row. Rows with no
// value are dropped, so a machine with no swap has no swap line rather than a
// dash. Trailing padding is non-breaking: Qt trims ordinary trailing spaces,
// which would re-centre every line of the tooltip.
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

// "/dev/zram0" and "/swap/swapfile" shortened for a card row.
function shortDevice(name) {
  var s = trim(name)
  s = s.replace(/^\/dev\//, "")
  s = s.replace(/^\/swap\//, "/")
  return s.substring(0, MAX_NAME)
}
