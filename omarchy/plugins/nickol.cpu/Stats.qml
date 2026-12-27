import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Every number the widget shows, and the only thing in the plugin that reads a
// file.
//
// /proc and /sys are polled with FileView, not by spawning a command: at a
// 500ms cadence a Process costs a fork and an exec twice a second forever,
// while reload() costs one open/read/close and no process at all. The reads are
// synchronous (blockAllReads) so a sample is always the file as of this tick,
// never the previous one — the pattern Commons/WatchedFile.qml uses for the
// same reason.
//
// Nothing here touches a network or runs a command built from data: the only
// command is the one-shot sensor probe below, a fixed string.
QtObject {
  id: root

  // How often to sample. The caller clamps it; 500ms is this widget's default.
  property int intervalMs: 500
  // "C" or "F". Only display: the stored readings are always Celsius.
  property string temperatureUnit: "C"
  // Sampling stops when the widget goes away (bar relayout, plugin reload).
  property bool running: true
  // Number of usage samples the card's history keeps.
  property int historySamples: 90

  // ---- Readings ---------------------------------------------------------
  // null / empty means "not sampled yet" or "this machine does not report it".

  property bool sampled: false        // at least one file read
  property bool ready: false          // two reads: the percentages mean something
  property int coreCount: 0
  property string modelName: ""
  property string governor: ""
  property string tempSource: ""
  property string powerSource: ""
  property var powerMaxUj: null
  // "uj" for an energy counter whose slope gives the watts, "mw" for a sensor
  // that reports power directly, "" when this machine offers neither.
  property string powerUnit: ""
  // A counter that exists but cannot be read: RAPL is root-only by default on
  // many distros, and the card says so instead of missing a field in silence.
  property string powerLockedPath: ""
  property int powerWindowMs: 2000

  property var usage: null            // % busy, all cores
  property var coreUsage: []          // % busy per core
  property var load1: null
  property var load5: null
  property var load15: null
  property var runnable: null
  property var totalTasks: null

  property var freqAvgMhz: null       // per-core average, from /proc/cpuinfo
  property var freqMinMhz: null
  property var freqMaxMhz: null
  property var coreFreqMhz: []

  property var tempC: null            // package temperature
  property var tempMaxC: null         // the sensor's own throttle limit
  property var tempCritC: null        // and its shutdown limit

  property var powerW: null           // package power draw, watts
  property var powerLimitW: null      // PL1, when the board states one
  property var energySamples: []      // [ms, microjoules], oldest first

  property var history: []            // usage %, oldest first

  // ---- Sources ----------------------------------------------------------

  readonly property FileView statFile: FileView {
    path: "/proc/stat"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView loadFile: FileView {
    path: "/proc/loadavg"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView cpuinfoFile: FileView {
    path: "/proc/cpuinfo"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  readonly property FileView governorFile: FileView {
    path: "/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"
    preload: false
    blockAllReads: true
    printErrors: false
  }
  // Path unknown until the probe answers; an empty path reads as nothing.
  property FileView tempFile: FileView {
    path: ""
    preload: false
    blockAllReads: true
    printErrors: false
  }
  property FileView powerFile: FileView {
    path: ""
    preload: false
    blockAllReads: true
    printErrors: false
  }

  // ---- Previous snapshot ------------------------------------------------
  // /proc/stat counters are cumulative: a percentage is a difference between
  // two reads, so the last one has to be kept.

  property var prevAll: null
  property var prevCores: []
  property int ticks: 0
  property int probeAttempts: 0
  property int powerProbeAttempts: 0

  // ---- One tick ---------------------------------------------------------

  function sample() {
    root.ticks += 1
    var stat = Model.parseStat(read(statFile))
    var info = Model.parseCpuinfo(read(cpuinfoFile))
    var load = Model.parseLoadavg(read(loadFile))

    root.modelName = Model.shortModel(info.model)
    root.governor = Model.trim(read(governorFile))
    root.coreCount = Math.max(stat.cores.length, info.cores.length)

    root.usage = Model.usagePercent(root.prevAll, stat.all)
    root.coreUsage = Model.coreUsages(root.prevCores, stat.cores)
    root.prevAll = stat.all
    root.prevCores = stat.cores

    root.load1 = load.l1
    root.load5 = load.l5
    root.load15 = load.l15
    root.runnable = load.runnable
    root.totalTasks = load.tasks

    var freq = Model.summarize(info.cores)
    root.coreFreqMhz = info.cores
    root.freqAvgMhz = freq.avg
    root.freqMinMhz = freq.min
    root.freqMaxMhz = freq.max

    if (tempFile.path !== "") root.tempC = Model.milliToC(read(tempFile))
    else if (root.ticks % 20 === 0) root.startProbe()

    if (powerFile.path !== "") root.readPower()
    // Every ten seconds at the default cadence, or every twenty while the only
    // answer is a counter that cannot be read: that is a permissions problem
    // someone may fix, and a slow retry costs one short command.
    else if (root.ticks % (root.powerLockedPath === "" ? 20 : 40) === 0) root.startPowerProbe()

    root.sampled = true
    // The first tick only fills the snapshot, so nothing claims 0% busy.
    root.ready = root.usage !== null
    root.history = Model.pushHistory(root.history, root.usage, root.historySamples)
  }

  // Reload then read, so the value is this tick's file and not one still in
  // flight from a background read.
  function read(view) {
    if (!view || view.path === "") return ""
    view.reload()
    return String(view.text() || "")
  }

  // ---- Package power ---------------------------------------------------
  // Either a sensor that states watts, or an energy counter whose slope over
  // the last couple of seconds is the wattage. A counter that stops answering
  // (module unloaded, permission revoked) clears the field rather than leaving
  // the last number up there looking current.
  function readPower() {
    if (root.powerUnit === "mw") {
      root.powerW = Model.milliToW(read(powerFile))
      return
    }
    var uj = Model.toNum(read(powerFile))
    if (uj === null) {
      root.powerW = null
      root.energySamples = []
      return
    }
    root.energySamples = Model.pushEnergy(root.energySamples, Date.now(), uj, root.powerWindowMs)
    root.powerW = Model.wattsFromEnergy(root.energySamples, root.powerMaxUj)
  }

  // Same shape as the temperature probe: one command, a few attempts, then
  // left alone. Nothing about it depends on the temperature answer, so the two
  // probes run independently and a board can have either.
  readonly property Process powerProbe: Process {
    id: powerProbe
    command: ["/usr/bin/env", "sh", "-c", Model.powerProbeScript()]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var found = Model.parsePowerProbe(String(this.text || ""))
        root.powerLockedPath = found.lockedPath
        if (found.path === "") return
        root.powerSource = found.path
        root.powerUnit = found.unit
        root.powerMaxUj = found.maxUj
        root.powerLimitW = found.limitW
        powerFile.path = found.path
        Qt.callLater(root.readPower)
      }
    }
  }
  function startPowerProbe() {
    if (powerFile.path !== "" || powerProbe.running) return
    // A machine genuinely without a power sensor is probed three times and left
    // alone; one with a sensor this user may not read keeps asking, because the
    // usual fix there is a udev rule added while the shell is running.
    if (root.powerProbeAttempts >= 3 && root.powerLockedPath === "") return
    root.powerProbeAttempts += 1
    powerProbe.running = true
  }

  // ---- The temperature sensor ------------------------------------------
  // coretemp, k10temp and friends live under a hwmon index that changes with
  // what else is plugged in, so the path is resolved once at startup rather
  // than guessed, and its static limits come back with it.
  //
  // Quickshell's Process does not start itself, and a `running: true` binding
  // would relaunch it the moment it exits, so the start is a call. A probe that
  // answers with nothing — a module still loading, say — is retried on a slow
  // tick and then left alone: a board genuinely without a CPU sensor loses the
  // field instead of forking forever.
  readonly property Process tempProbe: Process {
    id: tempProbe
    command: ["/usr/bin/env", "sh", "-c", Model.tempProbeScript()]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var found = Model.parseTempProbe(String(this.text || ""))
        if (found.path === "") return
        root.tempSource = found.path
        root.tempMaxC = found.maxC
        root.tempCritC = found.critC
        tempFile.path = found.path
        Qt.callLater(root.sample)
      }
    }
  }

  function startProbe() {
    if (tempFile.path !== "" || tempProbe.running || root.probeAttempts >= 3) return
    root.probeAttempts += 1
    tempProbe.running = true
  }

  Component.onCompleted: {
    Qt.callLater(root.startProbe)
    Qt.callLater(root.startPowerProbe)
  }

  // ---- Cadence ----------------------------------------------------------
  // triggeredOnStart so the pill has temperature and frequency immediately
  // instead of after the first interval.
  readonly property Timer pollTimer: Timer {
    interval: Math.max(100, root.intervalMs)
    running: root.running
    repeat: true
    triggeredOnStart: true
    onTriggered: root.sample()
  }

  // Plain structured output for `omarchy-shell nickol.cpu status`: what the
  // pill is showing and what it was measured from, without a screenshot.
  function status() {
    return JSON.stringify({
      sampled: root.sampled,
      ready: root.ready,
      intervalMs: root.intervalMs,
      coreCount: root.coreCount,
      model: root.modelName,
      governor: root.governor,
      usage: root.usage,
      coreUsage: root.coreUsage,
      load1: root.load1, load5: root.load5, load15: root.load15,
      runnable: root.runnable, tasks: root.totalTasks,
      freqAvgMhz: root.freqAvgMhz, freqMinMhz: root.freqMinMhz, freqMaxMhz: root.freqMaxMhz,
      tempC: root.tempC, tempMaxC: root.tempMaxC, tempCritC: root.tempCritC,
      tempSource: root.tempSource,
      powerW: root.powerW, powerUnit: root.powerUnit, powerLimitW: root.powerLimitW,
      powerSource: root.powerSource, powerLockedPath: root.powerLockedPath,
      energyWindow: root.energySamples.length,
      samples: root.history.length,
      ticks: root.ticks,
      probeAttempts: root.probeAttempts,
      powerProbeAttempts: root.powerProbeAttempts
    })
  }

  // Limits the widget shows as text, converted to the configured unit.
  readonly property var tempDisplayC: Model.toUnit(root.tempC, root.temperatureUnit)
  readonly property var tempMaxDisplayC: Model.toUnit(root.tempMaxC, root.temperatureUnit)
  readonly property var tempCritDisplayC: Model.toUnit(root.tempCritC, root.temperatureUnit)
}
