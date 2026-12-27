import QtQuick
import QtQuick.Layouts
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// CPU: load, clock and package temperature in the bar, per core in the card.
//
// This is the manifest entry point. It holds the pill, the card and the
// settings; every number comes from Stats.qml, which is the only reader of
// /proc and /sys.
BarWidget {
  id: root

  moduleName: "nickol.cpu"

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // ---- Settings ---------------------------------------------------------

  readonly property int pollIntervalMs: Model.clampInt(setting("pollIntervalMs", 500), 250, 60000, 500)
  readonly property bool showIcon: Model.asBool(setting("showIcon", true), true)
  readonly property bool showLoad: Model.asBool(setting("showLoad", true), true)
  readonly property bool showFrequency: Model.asBool(setting("showFrequency", true), true)
  readonly property bool showPower: Model.asBool(setting("showPower", true), true)
  readonly property bool showTemperature: Model.asBool(setting("showTemperature", true), true)
  readonly property string temperatureUnit: Model.normalizeUnit(setting("temperatureUnit", "C"))
  readonly property int loadWarnFrom: Model.clampInt(setting("loadWarnFrom", 60), 0, 100, 60)
  readonly property int loadAlertFrom: Model.clampInt(setting("loadAlertFrom", 90), 0, 100, 90)
  readonly property int tempWarnFrom: Model.clampInt(setting("tempWarnFrom", 75), 0, 120, 75)
  readonly property int tempAlertFrom: Model.clampInt(setting("tempAlertFrom", 95), 0, 120, 95)
  // Space either side of the readings in the bar. The shell's default is 8.5,
  // the bar's own widgets use about 5; a gap between two readouts only has to
  // be wider than the space between the digits inside one.
  readonly property int sideMargin: Model.clampInt(setting("horizontalMargin", 3), 0, 12, 3)
  readonly property int historySamples: Model.clampInt(setting("historySamples", 90), 10, 400, 90)
  // Thresholds are written in the display unit; the comparison runs in the
  // sensor's own Celsius.
  readonly property int tempWarnC: Math.round(Model.fromUnit(tempWarnFrom, temperatureUnit))
  readonly property int tempAlertC: Math.round(Model.fromUnit(tempAlertFrom, temperatureUnit))

  // 󰻠, md-cpu-64-bit.
  readonly property string markGlyph: "󰻠"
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
    temperatureUnit: root.temperatureUnit
    historySamples: root.historySamples
  }

  // ---- The pill ---------------------------------------------------------
  // A null reading is no text at all, and a missing part simply is not in the
  // pill: a board without a CPU sensor shows load and clock, not a dash.

  readonly property string loadText: stats.usage === null
    ? ""
    : Commons.I18n.formatNumber(stats.usage, 0) + "%"
  readonly property string freqText: stats.freqAvgMhz === null
    ? ""
    : Commons.I18n.formatNumber(Model.mhzToGhz(stats.freqAvgMhz), 1) + "GHz"
  readonly property string tempText: stats.tempDisplayC === null
    ? ""
    : Commons.I18n.formatNumber(stats.tempDisplayC, 0) + "°"
  readonly property string powerText: stats.powerW === null
    ? ""
    : Model.wattsShort(stats.powerW)
  readonly property string loadavgText: stats.load1 === null
    ? ""
    : Commons.I18n.formatNumber(stats.load1, 2) + " · "
      + Commons.I18n.formatNumber(stats.load5, 2) + " · "
      + Commons.I18n.formatNumber(stats.load15, 2)

  // The widest each field gets in practice, so the slot can be reserved up
  // front. Two updates a second would otherwise shake everything beside the
  // pill every time a reading gained a digit. Deliberately not the theoretical
  // maximum: reserving "100%" and "10.0GHz" keeps a dead gap in the bar for
  // numbers a machine never reaches, which reads as padding that belongs to
  // nothing. A reading that does outrun its field widens the pill once, then
  // holds there.
  readonly property string loadWidest: root.showLoad ? "99%" : ""
  readonly property string freqWidest: root.showFrequency ? "9,9GHz" : ""
  readonly property string powerWidest: root.showPower && stats.powerW !== null ? "999W" : ""
  readonly property string tempWidest: root.showTemperature
    ? (root.temperatureUnit === "F" ? "212°" : "99°") : ""

  readonly property string pillReadings: Model.barText([
    root.showLoad ? root.loadText : "",
    root.showFrequency ? root.freqText : "",
    root.showPower ? root.powerText : "",
    root.showTemperature ? root.tempText : ""
  ])
  readonly property string pillText: {
    var readings = root.pillReadings
    if (!root.showIcon) return readings
    return readings === "" ? root.markGlyph : root.markGlyph + " " + readings
  }
  readonly property string widestPill: {
    var parts = []
    if (root.showIcon) parts.push(root.markGlyph)
    if (root.loadWidest !== "") parts.push(root.loadWidest)
    if (root.freqWidest !== "") parts.push(root.freqWidest)
    if (root.powerWidest !== "") parts.push(root.powerWidest)
    if (root.tempWidest !== "") parts.push(root.tempWidest)
    return parts.join(" ")
  }

  // The worse of the two bands the pill reports for: one core at full tilt and
  // a package about to throttle both deserve the colour.
  readonly property int pillTier: Math.max(
    root.showLoad ? Model.tier(stats.usage, root.loadWarnFrom, root.loadAlertFrom) : 0,
    root.showTemperature ? Model.tier(stats.tempC, root.tempWarnC, root.tempAlertC) : 0
  )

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

  readonly property string tooltip: Model.tooltip(strings.t("tooltip.title"), [
    [strings.t("row.load"), root.loadText],
    [strings.t("row.frequency"), root.freqText],
    [strings.t("row.power"), root.powerText],
    [strings.t("row.temperature"), root.tempText],
    [strings.t("row.loadavg"), root.loadavgText],
    [strings.t("row.governor"), stats.governor]
  ])

  TextMetrics {
    id: widestMetrics
    font.family: root.bar ? root.bar.fontFamily : Style.font.family
    font.pixelSize: Style.font.body
    text: root.widestPill
  }
  TextMetrics {
    id: pillMetrics
    font.family: root.bar ? root.bar.fontFamily : Style.font.family
    font.pixelSize: Style.font.body
    text: root.pillText
  }

  visible: stats.sampled
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  // WidgetButton, not BarIconButton: the latter is glyph-only and clips text.
  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.pillText
    // Tighter than the 8.5 default: with the reserved slot above it, the wider
    // margin only ever added empty bar to a widget that had nothing to show in
    // it.
    horizontalMargin: root.sideMargin
    hasVisualContent: text !== ""
    tooltipText: root.tooltip
    foreground: root.pillColor
    // The current pill is in the max so a locale with wider digits, say, can
    // never be clipped by the reserve.
    fixedWidth: widestMetrics.width > 0 || pillMetrics.width > 0
      ? Math.max(widestMetrics.width, pillMetrics.width) + scaledHorizontalMargin * 2
      : -1

    onPressed: function(mouseButton) {
      // Middle-click drops into btop, focusing an existing window rather than
      // stacking up terminals.
      if (mouseButton === Qt.MiddleButton) Quickshell.execDetached(root.btopCommand)
      else if (mouseButton === Qt.RightButton) root.refresh()
      else root.popupOpen = !root.popupOpen
    }
  }

  // ---- Colours ----------------------------------------------------------

  function loadColor(value) {
    var t = Model.tier(value, root.loadWarnFrom, root.loadAlertFrom)
    return t === 2 ? Commons.Color.urgent : (t === 1 ? Commons.Color.warning : Commons.Color.popups.text)
  }

  function tempColor(value) {
    var t = Model.tier(value, root.tempWarnC, root.tempAlertC)
    return t === 2 ? Commons.Color.urgent : (t === 1 ? Commons.Color.warning : Commons.Color.popups.text)
  }

  // ---- The card's rows --------------------------------------------------

  // Fixed keys, not the rows that happen to have a value: a Repeater over a
  // fresh array would rebuild every row twice a second. A row with nothing to
  // show hides itself instead of dropping out of the model.
  readonly property var rowKeys: ["load", "loadavg", "frequency", "frequency_range",
    "power", "temperature", "limit", "governor", "tasks"]

  // The draw, and the ceiling it is measured against when the board states one.
  // A counter this machine will not let anyone read gets a word about that
  // rather than a row that is silently missing.
  readonly property string powerRowText: stats.powerW !== null
    ? (stats.powerLimitW === null
        ? Model.watts(stats.powerW)
        : Model.watts(stats.powerW) + " / " + Model.watts(stats.powerLimitW))
    : (stats.powerLockedPath !== "" ? strings.t("power.locked") : "")

  readonly property string freqRangeText: stats.freqMinMhz === null || stats.freqMaxMhz === null
    ? ""
    : Commons.I18n.formatNumber(Model.mhzToGhz(stats.freqMinMhz), 2) + "–"
      + Commons.I18n.formatNumber(Model.mhzToGhz(stats.freqMaxMhz), 2) + " GHz"
  readonly property string tempLongText: stats.tempDisplayC === null
    ? ""
    : Commons.I18n.formatNumber(stats.tempDisplayC, 1) + " " + strings.t("unit." + temperatureUnit)
  readonly property string tempLimitText: stats.tempMaxC === null && stats.tempCritC === null
    ? ""
    : [
        stats.tempMaxDisplayC === null ? ""
          : strings.t("row.throttle") + " " + Commons.I18n.formatNumber(stats.tempMaxDisplayC, 0) + "°",
        stats.tempCritDisplayC === null ? ""
          : strings.t("row.shutdown") + " " + Commons.I18n.formatNumber(stats.tempCritDisplayC, 0) + "°"
      ].filter(function (s) { return s !== "" }).join("  ")
  readonly property string tasksText: stats.runnable === null || stats.totalTasks === null
    ? ""
    : Commons.I18n.formatNumber(stats.runnable, 0) + " / " + Commons.I18n.formatNumber(stats.totalTasks, 0)

  function rowValue(key) {
    switch (key) {
      case "load": return root.loadText
      case "loadavg": return root.loadavgText
      case "frequency": return root.freqText
      case "frequency_range": return root.freqRangeText
      case "power": return root.powerRowText
      case "temperature": return root.tempLongText
      case "limit": return root.tempLimitText
      case "governor": return stats.governor
      case "tasks": return root.tasksText
    }
    return ""
  }

  function rowColor(key) {
    if (key === "load") return root.loadColor(stats.usage)
    if (key === "temperature") return root.tempColor(stats.tempC)
    return Commons.Color.popups.text
  }

  // ---- The card's graphs ------------------------------------------------

  // Slots, not samples: the delegates survive a tick, so a bar animates to its
  // new height instead of being thrown away and built again twice a second.

  readonly property var coreSlots: {
    var out = []
    var n = Math.min(stats.coreCount, 64)
    for (var i = 0; i < n; i++) out.push(i)
    return out
  }

  // Only filled while the card is open, and only as wide as the card: 90
  // samples at a 320px card would otherwise be a row of sub-pixel bars.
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
  function historyValue(slot) {
    var at = stats.history.length - root.historySlotCount + slot
    if (at < 0 || at >= stats.history.length) return null
    var v = Number(stats.history[at])
    return Model.isNum(v) ? Model.clamp(v, 0, 100) : null
  }

  // Two columns from five cores up: a single column of twelve rows would make
  // the card taller than it needs to be, and three would not fit its width.
  readonly property int coreColumns: stats.coreCount > 4 ? 2 : 1

  PopupCard {
    id: card
    anchorItem: button
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: card.fittedContentWidth(Style.space(320))
    contentHeight: card.fittedContentHeight(body.implicitHeight)

    Column {
      id: body
      width: parent.width
      spacing: Style.space(10)

      // Header: what this is, and which chip it is measuring.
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
          text: stats.modelName
          color: root.labelColor
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          width: parent.width
          elide: Text.ElideRight
        }
      }

      // Recent total load, so a spike that already passed is still readable.
      Row {
        id: historyRow
        width: parent.width
        height: Style.space(34)
        spacing: 0
        Repeater {
          model: root.historySlots
          delegate: Item {
            required property var modelData
            readonly property var value: root.historyValue(modelData)
            width: historyRow.width / Math.max(1, root.historySlotCount)
            height: historyRow.height
            Rectangle {
              anchors.bottom: parent.bottom
              anchors.horizontalCenter: parent.horizontalCenter
              visible: parent.value !== null
              width: Math.max(1, parent.width * 0.66)
              height: Math.max(2, parent.height * Number(parent.value === null ? 0 : parent.value) / 100)
              color: root.loadColor(parent.value)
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
              color: modelData === "load" || modelData === "temperature"
                ? root.rowColor(modelData) : Commons.Color.popups.text
              font.family: Style.font.family
              font.pixelSize: Style.font.body
            }
          }
        }
      }

      // Per core: the average above hides a machine with one pegged core.
      Column {
        visible: stats.usage !== null && root.coreSlots.length > 0
        width: parent.width
        spacing: Style.space(6)

        Text {
          textFormat: Text.PlainText
          text: strings.tn("panel.cores", stats.coreCount).arg(Commons.I18n.formatNumber(stats.coreCount, 0))
          color: Commons.Color.popups.text
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          font.bold: true
        }

        GridLayout {
          width: parent.width
          columns: root.coreColumns
          columnSpacing: Style.space(10)
          rowSpacing: Style.space(4)

          Repeater {
            model: root.coreSlots
            delegate: Row {
              required property var modelData
              readonly property var value: stats.coreUsage[modelData]
              spacing: Style.space(5)

              Text {
                width: Style.space(20)
                horizontalAlignment: Text.AlignRight
                verticalAlignment: Text.AlignVCenter
                textFormat: Text.PlainText
                text: String(modelData)
                color: root.labelColor
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }
              Rectangle {
                // Two columns of label + bar + percent have to fit the card,
                // which is why the bar is narrower once there are two of them.
                width: root.coreColumns > 1 ? Style.space(70) : Style.space(90)
                height: Style.space(6)
                radius: height / 2
                anchors.verticalCenter: parent.verticalCenter
                color: Commons.Color.popups.border
                Rectangle {
                  width: parent.width * (value === null || value === undefined
                    ? 0 : Math.max(0, Math.min(100, Number(value))) / 100)
                  height: parent.height
                  radius: parent.radius
                  color: root.loadColor(value)
                  Behavior on width {
                    NumberAnimation { duration: Style.duration(180); easing.type: Easing.OutCubic }
                  }
                }
              }
              Text {
                width: Style.space(34)
                verticalAlignment: Text.AlignVCenter
                textFormat: Text.PlainText
                text: value === null || value === undefined
                  ? "" : Commons.I18n.formatNumber(value, 0) + "%"
                color: Commons.Color.popups.text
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

  // omarchy-shell shell toggle nickol.cpu
  IpcHandler {
    target: "nickol.cpu"

    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.togglePanel() }
    function refresh(): void { root.broadcast("refresh") }
    function status(): string { return root.readings.status() }
    function readout(): string { return root.readings.status() }
  }
}
