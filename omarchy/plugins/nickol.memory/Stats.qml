import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Every number the widget shows, and the only thing in the plugin that reads a
// file.
//
// /proc and /sys are polled with FileView, not by spawning a command: at a
// five-second cadence a Process costs a fork and an exec forever, while
// reload() costs one open/read/close and no process at all. The reads are
// synchronous (blockAllReads) so a sample is always the file as of this tick,
// never the previous one — the pattern Commons/WatchedFile.qml uses for the
// same reason.
//
// Nothing here touches a network, and the only command is the one-shot page
// size lookup below, a fixed string.
QtObject {
  id: root

  // How often to sample. The caller clamps it; 5000ms is this widget's default.
  property int intervalMs: 5000
  // Sampling stops when the widget goes away (bar relayout, plugin reload).
  property bool running: true
  // Number of samples the card's history keeps.
  property int historySamples: 120

  // ---- Readings ---------------------------------------------------------
  // null / empty means "not sampled yet" or "this machine does not report it".

  property bool sampled: false        // at least one file read
  property bool ready: false          // enough reads for rates and percentages
  property int pageSizeKb: 4          // pswpin/pswpout are counted in pages

  property var mem: null              // derived summary, in KiB
  property var swap: null             // { devices, totalKb, usedKb }

  property var ramPercent: null
  property var swapPercent: null

  // Swap traffic between the last two samples, KiB/s, plus the totals since
  // boot from the same counters.
  property var swapInKb: null
  property var swapOutKb: null
  property var swapTotalInKb: null
  property var swapTotalOutKb: null

  // PSI, { some: {...}, full: {...} }; null where the kernel has no PSI.
  property var memPressure: null
  property var ioPressure: null

  property var zram: null             // /sys/block/zram0/mm_stat, in KiB
  property var oomKills: null
  property var allocStalls: null

  property var history: []            // RAM %, oldest first
  property var swapHistory: []        // swap %, oldest first

  // ---- Sources ----------------------------------------------------------

  readonly property FileView meminfoFile: FileView {
    path: "/proc/meminfo"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView swapsFile: FileView {
    path: "/proc/swaps"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView vmstatFile: FileView {
    path: "/proc/vmstat"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView memPressureFile: FileView {
    path: "/proc/pressure/memory"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView ioPressureFile: FileView {
    path: "/proc/pressure/io"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  // Absent on a machine without zram, and an unread FileView reads as nothing.
  readonly property FileView zramFile: FileView {
    path: "/sys/block/zram0/mm_stat"
    preload: false
    blockAllReads: true
    printErrors: false
  }

  // ---- Previous sample --------------------------------------------------
  // Swap traffic is a difference between two reads of /proc/vmstat, so both the
  // last counters and the moment they were taken have to be kept.

  property var prevVmstat: null
  property real prevStamp: 0
  property int ticks: 0

  // ---- One tick ---------------------------------------------------------

  function sample() {
    root.ticks += 1
    var now = Date.now()

    var info = Model.parseMeminfo(read(meminfoFile))
    var summary = Model.memSummary(info)
    var swaps = Model.parseSwaps(read(swapsFile))
    var vmstat = Model.parseVmstat(read(vmstatFile))

    root.mem = summary
    root.swap = swaps

    if (summary) {
      root.ramPercent = Model.percentOf(summary.usedKb, summary.totalKb)
      var swapTotal = summary.swapTotalKb > 0 ? summary.swapTotalKb : swaps.totalKb
      var swapUsed = summary.swapTotalKb > 0
        ? summary.swapTotalKb - summary.swapFreeKb
        : swaps.usedKb
      root.swapPercent = swapTotal > 0 ? Model.percentOf(swapUsed, swapTotal) : null
    } else {
      root.ramPercent = null
      root.swapPercent = swaps.totalKb > 0 ? Model.percentOf(swaps.usedKb, swaps.totalKb) : null
    }

    // The file, not the timer: a tick the shell was busy running something else
    // still measures the interval it actually covered.
    var rates = Model.swapRates(root.prevVmstat, vmstat, now - root.prevStamp, root.pageSizeKb)
    root.prevVmstat = vmstat
    root.prevStamp = now
    if (rates) {
      root.swapInKb = rates.inKb
      root.swapOutKb = rates.outKb
      root.swapTotalInKb = rates.totalInKb
      root.swapTotalOutKb = rates.totalOutKb
    }
    root.oomKills = vmstat.oomKill
    root.allocStalls = vmstat.allocstall

    root.memPressure = readPressure(memPressureFile)
    root.ioPressure = readPressure(ioPressureFile)
    root.zram = Model.parseZramStat(read(zramFile))

    root.sampled = root.mem !== null || root.swap !== null
    root.ready = root.ramPercent !== null
    root.history = Model.pushHistory(root.history, root.ramPercent, root.historySamples)
    root.swapHistory = Model.pushHistory(root.swapHistory, root.swapPercent, root.historySamples)
  }

  // Reload then read, so the value is this tick's file and not one still in
  // flight from a background read.
  function read(view) {
    if (!view || view.path === "") return ""
    view.reload()
    return String(view.text() || "")
  }

  // An unreadable pressure file is a kernel without PSI, not zero pressure.
  function readPressure(view) {
    var text = read(view)
    var parsed = Model.parsePressure(text)
    return parsed.some || parsed.full ? parsed : null
  }

  // ---- Page size --------------------------------------------------------
  // /proc/vmstat counts swapped pages, so turning them into bytes needs the
  // page size, which is 4 KiB on most machines and not on all of them. Asked
  // once, with a fixed command; until it answers the default stands.
  readonly property Process pageSize: Process {
    id: pageSize
    command: ["/usr/bin/env", "getconf", "PAGESIZE"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var bytes = Model.toNum(String(this.text || ""))
        if (bytes !== null && bytes > 0) root.pageSizeKb = Math.round(bytes / 1024)
      }
    }
  }

  function startPageSize() {
    if (pageSize.running) return
    pageSize.running = true
  }

  Component.onCompleted: {
    Qt.callLater(root.startPageSize)
    Qt.callLater(root.sample)
  }

  // ---- Cadence ----------------------------------------------------------
  // triggeredOnStart so the pill has numbers immediately instead of after the
  // first interval.
  readonly property Timer pollTimer: Timer {
    interval: Math.max(250, root.intervalMs)
    running: root.running
    repeat: true
    triggeredOnStart: true
    onTriggered: root.sample()
  }

  // Plain structured output for `omarchy-shell nickol.memory status`: what the
  // pill is showing and what it was measured from, without a screenshot.
  function status() {
    return JSON.stringify({
      sampled: root.sampled,
      ready: root.ready,
      intervalMs: root.intervalMs,
      pageSizeKb: root.pageSizeKb,
      mem: root.mem,
      ramPercent: root.ramPercent,
      swapPercent: root.swapPercent,
      swap: root.swap,
      swapInKb: root.swapInKb, swapOutKb: root.swapOutKb,
      swapTotalInKb: root.swapTotalInKb, swapTotalOutKb: root.swapTotalOutKb,
      memPressure: root.memPressure,
      ioPressure: root.ioPressure,
      zram: root.zram,
      oomKills: root.oomKills,
      allocStalls: root.allocStalls,
      samples: root.history.length,
      ticks: root.ticks
    })
  }
}
