import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Memory: RAM and swap in the bar, the whole picture in the card.
//
// This is the manifest entry point. It holds the pill, the card and the
// settings; every number comes from Stats.qml, which is the only reader of
// /proc and /sys.
BarWidget {
  id: root

  moduleName: "nickol.memory"

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // ---- Settings ---------------------------------------------------------

  readonly property int pollIntervalMs: Model.clampInt(setting("pollIntervalMs", 5000), 500, 60000, 5000)
  readonly property bool showIcon: Model.asBool(setting("showIcon", false), false)
  readonly property bool showSwap: Model.asBool(setting("showSwap", true), true)
  readonly property string pillContent: Model.normalizeMode(setting("pillContent", "used"))
  readonly property int ramWarnFrom: Model.clampInt(setting("ramWarnFrom", 75), 0, 100, 75)
  readonly property int ramAlertFrom: Model.clampInt(setting("ramAlertFrom", 90), 0, 100, 90)
  readonly property int swapWarnFrom: Model.clampInt(setting("swapWarnFrom", 25), 0, 100, 25)
  readonly property int swapAlertFrom: Model.clampInt(setting("swapAlertFrom", 60), 0, 100, 60)
  readonly property int pressureWarnFrom: Model.clampInt(setting("pressureWarnFrom", 10), 0, 100, 10)
  readonly property int pressureAlertFrom: Model.clampInt(setting("pressureAlertFrom", 30), 0, 100, 30)
  readonly property int historySamples: Model.clampInt(setting("historySamples", 120), 10, 400, 120)

  // 󰍛 md-memory, 󰓢 md-swap-vertical. Only with `showIcon`: the compact pill is
  // two numbers the reader already knows which is which.
  readonly property string ramGlyph: "󰍛"
  readonly property int maxDevices: 16
  readonly property var btopCommand: ["omarchy-launch-or-focus-tui", "btop"]

  property bool popupOpen: false

  function open() { popupOpen = true }
  function close() { popupOpen = false }
  function togglePanel() { popupOpen = !popupOpen }
  function refresh() { stats.sample() }

  // Shape contract for the bar's popout routing.
  readonly property bool opened: root.popupOpen

  // The readings, for the card, for IPC and for anything that wants the numbers
  // rather than the pill's strings.
  readonly property var readings: stats

  Stats {
    id: stats
    intervalMs: root.pollIntervalMs
    historySamples: root.historySamples
  }

  // ---- Numbers as text --------------------------------------------------

  readonly property var mem: stats.mem

  // One decimal, zero fractions dropped: "5.7", "31.3", "0".
  function num1(value) {
    if (!Model.isNum(value)) return ""
    return Model.trimZeroFraction(Commons.I18n.formatNumber(value, 1), Commons.I18n.decimal)
  }

  function gbValue(kb) {
    return root.num1(Model.kbToGb(kb))
  }

  function gb(kb) {
    var v = root.gbValue(kb)
    return v === "" ? "" : v + " GB"
  }

  function percent(value) {
    return Model.isNum(value) ? Commons.I18n.formatNumber(value, 0) + "%" : ""
  }

  // A byte count with the unit that fits it: 13 MB rather than 0.01 GB.
  function size(kb) {
    if (!Model.isNum(kb) || kb < 0) return ""
    var t = Model.kbTextValue(kb)
    return Commons.I18n.formatNumber(t.value, t.decimals) + " " + t.unit
  }

  function rate(kbPerSec) {
    if (!Model.isNum(kbPerSec) || kbPerSec < 0) return ""
    var t = Model.kbTextValue(kbPerSec)
    return Commons.I18n.formatNumber(t.value, t.decimals) + " " + t.unit + "/s"
  }

  // One slot of the pill: a bare number for the compact pair, a whole field
  // with its own unit for "used/total".
  function slotText(mode, usedKb, totalKb) {
    if (mode === "percent") return root.percent(Model.percentOf(usedKb, totalKb))
    if (mode === "usedTotal") {
      var used = root.gbValue(usedKb)
      var total = root.gbValue(totalKb)
      return used === "" || total === "" ? "" : used + "/" + total + " GB"
    }
    return root.gbValue(usedKb)
  }

  // ---- The pill ---------------------------------------------------------
  // A field with no reading produces no text: a machine with swap disabled
  // shows RAM alone rather than a zero invented for the second field.

  readonly property bool hasSwap: root.swapTotalKb > 0

  readonly property var swapTotalKb: root.mem && root.mem.swapTotalKb > 0
    ? root.mem.swapTotalKb
    : (stats.swap ? stats.swap.totalKb : 0)
  readonly property var swapUsedKb: root.mem && root.mem.swapTotalKb > 0
    ? Math.max(0, root.mem.swapTotalKb - (root.mem.swapFreeKb || 0))
    : (stats.swap ? stats.swap.usedKb : 0)

  readonly property var pressureSome10: stats.memPressure && stats.memPressure.some
    ? stats.memPressure.some.avg10 : null

  readonly property string ramSlot: root.mem === null
    ? "" : root.slotText(root.pillContent, root.mem.usedKb, root.mem.totalKb)
  readonly property string swapSlot: !root.showSwap || !root.hasSwap
    ? "" : root.slotText(root.pillContent, root.swapUsedKb, root.swapTotalKb)

  // One character of headroom, no more: the pill hugs its numbers and lets the
  // bar stretch when a reading gains a place value or a decimal, instead of
  // reserving the widest string the machine could ever show.

  // The compact pair puts both readings in one field and the unit once:
  // "5.7/0G" — RAM first, swap after the slash.
  function buildPair(ram, swap) {
    if (ram === "" && swap === "") return ""
    if (root.pillContent === "usedTotal") return Model.barText([ram, swap])
    var joined = ram === "" ? swap : (swap === "" ? ram : ram + "/" + swap)
    return root.pillContent === "used" ? joined + "G" : joined
  }

  function decorate(show, text) {
    if (text === "") return ""
    return show ? root.ramGlyph + " " + text : text
  }

  readonly property string pillText: root.decorate(root.showIcon,
    root.buildPair(root.ramSlot, root.swapSlot))

  // The three ways memory is in trouble: RAM eaten, swap taken, and tasks
  // actually stalled on either. The first two are usually invisible until the
  // third happens, which is why the pill reports all three.
  readonly property int ramTier: Model.tier(stats.ramPercent, root.ramWarnFrom, root.ramAlertFrom)
  readonly property int swapTier: Model.tier(stats.swapPercent, root.swapWarnFrom, root.swapAlertFrom)
  readonly property int pressureTier: Model.tier(root.pressureSome10, root.pressureWarnFrom, root.pressureAlertFrom)
  readonly property int pillTier: Math.max(root.ramTier, root.swapTier, root.pressureTier)

  // Push a color away from the surface it sits on, by a share of the room left
  // on that side, hue and saturation untouched: light text over a dark bar gets
  // lighter, and a theme that paints the bar over a bright wallpaper, whose
  // barForeground is a dark one, gets darker instead. The bar dims its own text
  // to blend into what is behind it; digits meant to be read want the opposite.
  function awayFrom(color, surface, share) {
    var light = color.hslLightness
    var back = surface.hslLightness
    if (!isFinite(light) || !isFinite(back)) return color
    var hue = color.hslHue
    var sat = color.hslSaturation
    var next = back <= 0.5
      ? Math.min(1, light + (1 - light) * share)
      : Math.max(0, light - light * share)
    return Qt.hsla(isFinite(hue) ? hue : 0, isFinite(sat) ? sat : 0, next, color.a)
  }

  readonly property color barSurface: root.bar ? root.bar.background : Commons.Color.background
  readonly property color pillColor: root.awayFrom(root.pillTier === 2
    ? Commons.Color.urgent
    : (root.pillTier === 1
        ? Commons.Color.warning
        : (root.bar ? root.bar.barForeground : Commons.Color.foreground)),
    root.barSurface, root.pillTier === 0 ? 0.45 : 0.3)

  // Secondary text. The theme's `muted` is a surface gray — #333333 here, about
  // 1.6:1 on the card, which is not a text color at all. The shell darkens its
  // own foreground for these labels (Qt.darker(foreground, 1.5)), so this follows
  // it: a shade of the theme's text instead of a shade of its background.
  readonly property color labelColor: Qt.darker(Commons.Color.popups.text, 1.45)

  readonly property string swapIoText: stats.swapInKb === null || stats.swapInKb === undefined
    ? ""
    : strings.t("io.in") + " " + root.rate(stats.swapInKb)
      + " · " + strings.t("io.out") + " " + root.rate(stats.swapOutKb)

  readonly property string tooltip: Model.tooltip(strings.t("tooltip.title"), [
    [strings.t("row.used"), root.gb(root.mem ? root.mem.usedKb : null)],
    [strings.t("row.total"), root.gb(root.mem ? root.mem.totalKb : null)],
    [strings.t("row.available"), root.gb(root.mem ? root.mem.availKb : null)],
    [strings.t("row.ram"), root.percent(stats.ramPercent)],
    [strings.t("row.swap"), root.hasSwap
      ? root.gb(root.swapUsedKb) + " / " + root.gb(root.swapTotalKb) : ""],
    [strings.t("row.pressure"), root.percent(root.pressureSome10)]
  ])

  TextMetrics {
    id: pillMetrics
    font.family: root.bar ? root.bar.fontFamily : Style.font.family
    font.pixelSize: Style.font.body
    text: root.pillText
  }
  // A digit is the only thing a reading can gain; "0" stands for it.
  TextMetrics {
    id: digitMetrics
    font.family: root.bar ? root.bar.fontFamily : Style.font.family
    font.pixelSize: Style.font.body
    text: "0"
  }

  readonly property int digitWidth: Math.round(digitMetrics.advanceWidth)
  readonly property int pillWidth: pillMetrics.width > 0
    ? Math.round(pillMetrics.width) + root.digitWidth : 0

  visible: stats.sampled
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  // WidgetButton, not BarIconButton: the latter is glyph-only and clips text.
  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.pillText
    // Tighter than the 8.5 default, which on top of the reserved slot left a
    // visibly wider gap here than between the bar's other widgets.
    horizontalMargin: 5
    hasVisualContent: text !== ""
    tooltipText: root.tooltip
    foreground: root.pillColor
    // Content plus one character. Nothing is clipped: the headroom is measured
    // with the same font the label uses.
    fixedWidth: root.pillWidth > 0 ? root.pillWidth + scaledHorizontalMargin * 2 : -1

    onPressed: function(mouseButton) {
      // Middle-click drops into btop, focusing an existing window rather than
      // stacking up terminals.
      if (mouseButton === Qt.MiddleButton) Quickshell.execDetached(root.btopCommand)
      else if (mouseButton === Qt.RightButton) root.refresh()
      else root.popupOpen = !root.popupOpen
    }
  }

  // ---- Colours ----------------------------------------------------------

  function barColor(value, warnFrom, alertFrom) {
    var t = Model.tier(value, warnFrom, alertFrom)
    return t === 2 ? Commons.Color.urgent : (t === 1 ? Commons.Color.warning : Commons.Color.popups.text)
  }

  function ramColor(value) { return root.barColor(value, root.ramWarnFrom, root.ramAlertFrom) }
  function swapColor(value) { return root.barColor(value, root.swapWarnFrom, root.swapAlertFrom) }
  function pressureColor(value) { return root.barColor(value, root.pressureWarnFrom, root.pressureAlertFrom) }

  // ---- The card's rows --------------------------------------------------

  // Fixed keys, not the rows that happen to have a value: a Repeater over a
  // fresh array would rebuild every row on every tick. A row with nothing to
  // show hides itself instead of dropping out of the model.
  readonly property var rowKeys: ["available", "free", "cache", "anon", "file", "shared",
    "dirty", "kstack", "pagetables", "vmalloc", "hugetlb", "committed"]
  readonly property var swapRowKeys: ["swapused", "swapio", "swapsince", "zram",
    "allocstall", "oom"]

  function rowValue(key) {
    var m = root.mem
    if (!m) return ""
    switch (key) {
      case "available": return root.size(m.availKb)
      case "free": return root.size(m.freeKb)
      case "cache": return root.size(m.reclaimKb)
      case "anon": return root.nonzero(m.anonKb)
      case "file": return root.nonzero(m.fileKb)
      case "shared": return root.nonzero(m.sharedKb)
      case "dirty": return root.nonzero(m.dirtyKb)
      case "kstack": return root.nonzero(m.kernelStackKb)
      case "pagetables": return root.nonzero(m.pageTablesKb)
      case "vmalloc": return root.nonzero(m.vmallocKb)
      case "hugetlb": return root.nonzero(m.hugetlbKb)
      case "committed":
        if (!Model.isNum(m.committedKb) || !Model.isNum(m.commitLimitKb) || m.commitLimitKb <= 0) return ""
        return root.size(m.committedKb) + " / " + root.size(m.commitLimitKb)
    }
    return ""
  }

  // Zero has nothing to say in a breakdown: "HugeTLB 0 KB" is noise, and a
  // reader looking for it finds its absence.
  function nonzero(kb) {
    return Model.isNum(kb) && kb > 0 ? root.size(kb) : ""
  }

  function swapRowValue(key) {
    switch (key) {
      case "swapused":
        if (!root.hasSwap) return ""
        return root.size(root.swapUsedKb) + " / " + root.size(root.swapTotalKb)
          + " (" + root.percent(stats.swapPercent) + ")"
      case "swapio": return root.swapIoText
      case "swapsince":
        if (!Model.isNum(stats.swapTotalInKb) && !Model.isNum(stats.swapTotalOutKb)) return ""
        return strings.t("io.in") + " " + root.size(stats.swapTotalInKb)
          + " · " + strings.t("io.out") + " " + root.size(stats.swapTotalOutKb)
      case "zram":
        var z = stats.zram
        // A zram device that has nothing compressed yet reports a few KiB of
        // bookkeeping, which is not a reading.
        if (!z || !Model.isNum(z.origKb) || z.origKb < 1024) return ""
        var ratio = Model.compressionRatio(z.origKb, z.usedKb)
        return root.size(z.usedKb) + " → " + root.size(z.origKb)
          + (ratio === null ? "" : " (" + Commons.I18n.formatNumber(ratio, 1) + "x)")
      case "allocstall":
        return Model.isNum(stats.allocStalls) && stats.allocStalls > 0
          ? Commons.I18n.formatNumber(stats.allocStalls, 0) : ""
      case "oom":
        return Model.isNum(stats.oomKills) && stats.oomKills > 0
          ? Commons.I18n.formatNumber(stats.oomKills, 0) : ""
    }
    return ""
  }

  function rowColor(key) {
    if (key === "available") return root.ramColor(stats.ramPercent)
    if (key === "swapused") return root.swapColor(stats.swapPercent)
    if (key === "oom" || key === "allocstall") return Commons.Color.urgent
    return Commons.Color.popups.text
  }

  // ---- The card's graphs and tables -------------------------------------

  // Slots, not samples: the delegates survive a tick, so a bar animates to its
  // new height instead of being thrown away and rebuilt every refresh.
  readonly property int historySlotCount: root.popupOpen && body.width > 0
    ? Math.max(8, Math.min(root.historySamples, Math.floor(body.width / 3)))
    : 0
  readonly property var historySlots: {
    var out = []
    for (var i = 0; i < root.historySlotCount; i++) out.push(i)
    return out
  }

  // The newest samples, right-aligned in the strip. A slot the history has not
  // grown into yet has no value, and draws nothing.
  function historyValue(list, slot) {
    var src = list || []
    var at = src.length - root.historySlotCount + slot
    if (at < 0 || at >= src.length) return null
    var v = Number(src[at])
    return Model.isNum(v) ? Model.clamp(v, 0, 100) : null
  }

  // Swap devices, again as slots: the list only changes when someone adds a
  // swapfile, and a row rebuilt on every tick would flicker.
  readonly property int deviceCount: stats.swap
    ? Math.min(stats.swap.devices.length, root.maxDevices) : 0
  readonly property var deviceSlots: {
    var out = []
    for (var i = 0; i < root.deviceCount; i++) out.push(i)
    return out
  }

  function deviceAt(slot) {
    return stats.swap && slot < stats.swap.devices.length ? stats.swap.devices[slot] : null
  }

  // Which device fills first, in one line: priority is what tells zram from a
  // swapfile, and per row it would crowd the bar out of the card.
  readonly property string priorityLine: {
    var parts = []
    for (var i = 0; i < root.deviceCount; i++) {
      var n = root.deviceName(i)
      if (n !== "") parts.push(n + " " + root.devicePriority(i))
    }
    return parts.length > 1
      ? strings.t("label.priority") + ": " + parts.join(" · ") : ""
  }

  function deviceName(slot) {
    var d = root.deviceAt(slot)
    return d ? Model.shortDevice(d.name) : ""
  }

  function devicePercent(slot) {
    var d = root.deviceAt(slot)
    return d ? Model.percentOf(d.usedKb, d.sizeKb) : null
  }

  function deviceSizeText(slot) {
    var d = root.deviceAt(slot)
    return d ? root.size(d.sizeKb) : ""
  }

  function devicePriority(slot) {
    var d = root.deviceAt(slot)
    return d === null ? "" : String(d.priority)
  }

  // ---- Pressure rows ----------------------------------------------------
  // Fixed cells, present only on kernels with PSI. "some" is the share of time
  // at least one task was stalled, "full" the share where all of them were —
  // full is the one that means the machine actually stopped.
  readonly property var pressureKeys: ["mem.some", "mem.full", "io.some", "io.full"]

  function pressureRow(key) {
    var parts = String(key).split(".")
    var p = parts[0] === "mem" ? stats.memPressure : stats.ioPressure
    return p && p[parts[1]] ? p[parts[1]] : null
  }

  function pressureVisible(key) { return root.pressureRow(key) !== null }

  readonly property var pressureWindows: ["avg10", "avg60", "avg300"]
  readonly property string pressureHeader: root.pressureWindows
    .map(function (w) { return strings.t("psi." + w) }).join(" · ")

  function pressureValue(key, window) {
    var r = root.pressureRow(key)
    if (!r) return ""
    var v = r[window]
    return Model.isNum(v) ? Commons.I18n.formatNumber(v, 1) : ""
  }

  // One line per reading, the three windows in the order of the header.
  function pressureTriple(key) {
    return root.pressureWindows
      .map(function (w) { return root.pressureValue(key, w) || "—" }).join(" · ")
  }

  function pressureAvg10(key) {
    var r = root.pressureRow(key)
    return r && Model.isNum(r.avg10) ? r.avg10 : null
  }

  readonly property bool hasPressure: root.pressureKeys
    .some(function (k) { return root.pressureVisible(k) })

  function pressureLabel(key) {
    var parts = String(key).split(".")
    return strings.t("psi." + parts[0]) + " · " + strings.t("psi." + parts[1])
  }

  readonly property string ramHeadline: root.mem === null
    ? "" : root.gb(root.mem.usedKb) + " / " + root.gb(root.mem.totalKb)

  PopupCard {
    id: card
    anchorItem: button
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: card.fittedContentWidth(Style.space(340))
    contentHeight: card.fittedContentHeight(body.implicitHeight)

    Column {
      id: body
      width: parent.width
      spacing: Style.space(10)

      // Header: what this is, and how much of it there is.
      Column {
        width: parent.width
        spacing: Style.space(2)
        Text {
          textFormat: Text.PlainText
          text: strings.t("panel.title")
          color: Commons.Color.popups.text
          font.family: Style.font.family
          font.pixelSize: Style.font.subtitle
          font.bold: true
        }
        Text {
          visible: text !== ""
          textFormat: Text.PlainText
          text: root.ramHeadline
          color: root.labelColor
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          width: parent.width
          elide: Text.ElideRight
        }
      }

      // ---- RAM ----------------------------------------------------------
      Column {
        visible: root.mem !== null
        width: parent.width
        spacing: Style.space(4)

        Row {
          width: parent.width
          spacing: Style.space(6)
          Text {
            textFormat: Text.PlainText
            text: strings.t("section.ram")
            color: Commons.Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            font.bold: true
          }
          Text {
            anchors.verticalCenter: parent.verticalCenter
            textFormat: Text.PlainText
            text: root.percent(stats.ramPercent)
            color: root.ramColor(stats.ramPercent)
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }
        }

        // How much of RAM is taken — and, underneath in amber, swap: the two
        // together say whether the box is paging, which RAM alone does not.
        Rectangle {
          width: parent.width
          height: Style.space(6)
          radius: height / 2
          color: Commons.Color.popups.border
          Rectangle {
            width: parent.width * (stats.ramPercent === null ? 0 : Number(stats.ramPercent) / 100)
            height: parent.height
            radius: parent.radius
            color: root.ramColor(stats.ramPercent)
            Behavior on width {
              NumberAnimation { duration: Style.duration(180); easing.type: Easing.OutCubic }
            }
          }
        }

        // Recent history, so a climb that already happened is still readable.
        Row {
          id: historyRow
          width: parent.width
          height: Style.space(30)
          spacing: 0
          Repeater {
            model: root.historySlots
            delegate: Item {
              required property var modelData
              readonly property var ram: root.historyValue(stats.history, modelData)
              readonly property var sw: root.historyValue(stats.swapHistory, modelData)
              width: historyRow.width / Math.max(1, root.historySlotCount)
              height: historyRow.height

              Rectangle {
                anchors.bottom: parent.bottom
                anchors.horizontalCenter: parent.horizontalCenter
                visible: parent.sw !== null && Number(parent.sw) > 0
                width: Math.max(1, parent.width * 0.66)
                height: Math.max(2, parent.height * Number(parent.sw === null ? 0 : parent.sw) / 100)
                color: Commons.Color.warning
                opacity: 0.5
              }
              Rectangle {
                anchors.bottom: parent.bottom
                anchors.horizontalCenter: parent.horizontalCenter
                visible: parent.ram !== null
                width: Math.max(1, parent.width * 0.66)
                height: Math.max(2, parent.height * Number(parent.ram === null ? 0 : parent.ram) / 100)
                color: root.ramColor(parent.ram)
              }
            }
          }
        }

        // One line per reading: label left, value right.
        Column {
          width: parent.width
          spacing: Style.space(3)
          Repeater {
            model: root.rowKeys
            delegate: Item {
              required property var modelData
              readonly property string label: strings.t("row." + modelData)
              readonly property string value: root.rowValue(modelData)
              visible: value !== ""
              width: parent.width
              height: line.height
              Text {
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                text: label
                color: root.labelColor
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
              Text {
                id: line
                anchors.right: parent.right
                textFormat: Text.PlainText
                text: value
                color: root.rowColor(modelData)
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
            }
          }
        }
      }

      // ---- Swap ---------------------------------------------------------
      Column {
        visible: root.hasSwap
        width: parent.width
        spacing: Style.space(4)

        Row {
          width: parent.width
          spacing: Style.space(6)
          Text {
            textFormat: Text.PlainText
            text: strings.t("section.swap")
            color: Commons.Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            font.bold: true
          }
          Text {
            anchors.verticalCenter: parent.verticalCenter
            textFormat: Text.PlainText
            text: root.percent(stats.swapPercent)
            color: root.swapColor(stats.swapPercent)
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }
        }

        Column {
          width: parent.width
          spacing: Style.space(3)
          Repeater {
            model: root.swapRowKeys
            delegate: Item {
              required property var modelData
              readonly property string label: strings.t("row." + modelData)
              readonly property string value: root.swapRowValue(modelData)
              visible: value !== ""
              width: parent.width
              height: line.height
              Text {
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                text: label
                color: root.labelColor
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
              Text {
                id: line
                anchors.right: parent.right
                textFormat: Text.PlainText
                text: value
                color: root.rowColor(modelData)
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
            }
          }
        }

        // Which device holds it: the kernel fills the highest priority first, so
        // zram takes the traffic long before a swapfile that never got a page.
        Column {
          visible: root.deviceCount > 0
          width: parent.width
          spacing: Style.space(4)

          Text {
            textFormat: Text.PlainText
            text: strings.tn("section.devices", root.deviceCount)
              .arg(Commons.I18n.formatNumber(root.deviceCount, 0))
            color: Commons.Color.popups.text
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            font.bold: true
          }

          Text {
            visible: root.priorityLine !== ""
            textFormat: Text.PlainText
            text: root.priorityLine
            color: root.labelColor
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
          }

          Column {
            width: parent.width
            spacing: Style.space(4)
            Repeater {
              model: root.deviceSlots
              delegate: Item {
                required property var modelData
                readonly property var pct: root.devicePercent(modelData)
                width: parent.width
                height: nameRow.height

                Text {
                  id: nameRow
                  anchors.left: parent.left
                  anchors.verticalCenter: parent.verticalCenter
                  width: Style.space(88)
                  textFormat: Text.PlainText
                  text: root.deviceName(modelData)
                  color: Commons.Color.popups.text
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                  elide: Text.ElideRight
                }
                // Size next to the name: a 32 GB swapfile and an 8 GB zram look
                // the same as empty bars otherwise.
                Text {
                  id: sizeRow
                  anchors.left: nameRow.right
                  anchors.leftMargin: Style.space(4)
                  anchors.verticalCenter: parent.verticalCenter
                  width: Style.space(70)
                  textFormat: Text.PlainText
                  text: root.deviceSizeText(modelData)
                  color: root.labelColor
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                }
                Text {
                  id: pctRow
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                  width: Style.space(40)
                  horizontalAlignment: Text.AlignRight
                  textFormat: Text.PlainText
                  text: Model.isNum(pct) ? Commons.I18n.formatNumber(pct, 0) + "%" : ""
                  color: root.swapColor(pct)
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                }
                Rectangle {
                  anchors.left: sizeRow.right
                  anchors.right: pctRow.left
                  anchors.leftMargin: Style.space(6)
                  anchors.rightMargin: Style.space(6)
                  anchors.verticalCenter: parent.verticalCenter
                  height: Style.space(6)
                  radius: height / 2
                  color: Commons.Color.popups.border
                  Rectangle {
                    width: parent.width * (Model.isNum(parent.pct)
                      ? Math.max(0, Math.min(100, Number(parent.pct))) / 100 : 0)
                    height: parent.height
                    radius: parent.radius
                    color: root.swapColor(parent.pct)
                    Behavior on width {
                      NumberAnimation { duration: Style.duration(180); easing.type: Easing.OutCubic }
                    }
                  }
                }
              }
            }
          }
        }
      }

      // ---- Pressure -----------------------------------------------------
      // The kernel's own answer to "is anything waiting on memory right now",
      // which a percentage cannot give: 95 % used with zero stalls is fine.
      Column {
        visible: root.hasPressure
        width: parent.width
        spacing: Style.space(2)

        Text {
          textFormat: Text.PlainText
          text: strings.t("section.pressure")
          color: Commons.Color.popups.text
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          font.bold: true
        }

        // The three averaging windows, once, over the rows below.
        Text {
          textFormat: Text.PlainText
          text: root.pressureHeader
          color: root.labelColor
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          width: parent.width
          horizontalAlignment: Text.AlignRight
        }

        Column {
          width: parent.width
          spacing: Style.space(2)
          Repeater {
            model: root.pressureKeys
            delegate: Item {
              required property var modelData
              readonly property string pkey: String(modelData)
              visible: root.pressureVisible(pkey)
              width: parent.width
              height: plabel.height

              Text {
                id: plabel
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                text: root.pressureLabel(pkey)
                color: root.labelColor
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }
              Text {
                anchors.right: parent.right
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                text: root.pressureTriple(pkey)
                color: root.pressureColor(root.pressureAvg10(pkey))
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }
            }
          }
        }
      }

      Text {
        textFormat: Text.PlainText
        text: strings.t("hint.clicks")
        color: root.labelColor
        font.family: Style.font.family
        font.pixelSize: Style.font.caption
      }
    }
  }

  // omarchy-shell shell toggle nickol.memory
  IpcHandler {
    target: "nickol.memory"

    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.togglePanel() }
    function refresh(): void { root.broadcast("refresh") }
    function status(): string { return root.readings.status() }
    // What the bar actually shows, as text: a check that does not need a
    // screenshot.
    function text(): string {
      return JSON.stringify({
        pill: root.pillText,
        content: root.pillContent,
        reserve: root.pillWidth,
        tooltip: root.tooltip,
        tier: root.pillTier,
        visible: root.visible,
        width: Math.round(root.implicitWidth),
        popupOpen: root.popupOpen
      })
    }
  }
}
