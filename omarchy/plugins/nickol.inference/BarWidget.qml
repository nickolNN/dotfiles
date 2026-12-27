import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Ui
import "Model.js" as Model

// Inference: the pill in the bar and the host of the card.
//
// This is the manifest entry point. It owns nothing but the pill and the IPC
// target; all state lives in Panel.qml, read through panelLoader.item. The
// shell routes panels by this shape (Bar.findPanelWidget looks for
// open/close/opened on the mounted widget), so the pill has to be what the bar
// sees.
BarWidget {
  id: root
  moduleName: "nickol.inference"

  readonly property var panel: panelLoader.item

  // Same mark the Omarchy menu uses for Inference, so the bar and the menu
  // point at one thing.
  readonly property string markGlyph: "󱚤"
  readonly property var statusCommand: ["omarchy-launch-floating-terminal-with-presentation", "inference status"]

  readonly property bool present: panel ? panel.present === true : true
  readonly property bool showIcon: panel ? panel.showIcon === true : true
  readonly property bool hideWhenStopped: panel ? panel.hideWhenStopped === true : false
  readonly property string readings: panel ? panel.barText : ""
  readonly property string stateName: panel ? Model.stateOf(panel) : "stopped"
  readonly property bool urgent: panel ? panel.urgent === true : false
  readonly property bool accent: panel ? panel.accent === true : false
  readonly property bool warning: panel ? panel.warning === true : false
  readonly property string pillText: {
    if (!root.showIcon) return root.readings
    return root.readings === "" ? root.markGlyph : root.markGlyph + " " + root.readings
  }
  readonly property string widestPill: {
    var w = panel ? panel.barWidest : ""
    if (!root.showIcon) return w
    return w === "" ? root.markGlyph : root.markGlyph + " " + w
  }
  readonly property string tooltip: {
    var state = panel ? panel.stateLabel : ""
    if (panel && panel.unmanaged === true) state = state + " / " + strings.t("managed.short")
    var extra = []
    if (panel && panel.resident.length > 0) extra.push(Model.shortModel(panel.resident[0]))
    var gen = Model.speedText(panel ? panel.tokS : null)
    if (gen !== null) extra.push(gen + " t/s")
    var pp = Model.speedText(panel ? panel.ppTokS : null)
    if (pp !== null) extra.push("prompt " + pp + " t/s")
    return strings.t("pill.tooltip").arg(state) + (extra.length > 0 ? "\n" + extra.join("  ·  ") : "")
  }

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // ---- Panel lifecycle contract (shell.summon/hide/toggle routing).
  readonly property bool opened: panel ? panel.opened === true : false
  readonly property bool popoutSwitchClosing: panel ? panel.popoutSwitchClosing === true : false

  function open() { if (panel) panel.open() }
  function close() { if (panel) panel.close() }
  function togglePanel() { if (panel) panel.toggle() }
  function closeForPopoutSwitch() { if (panel) panel.closeForPopoutSwitch() }
  function refresh() { if (panel) panel.refresh() }
  function act(kind) { if (panel) panel.act(kind) }

  function injectPanel() {
    var target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
  }

  // Hidden, not removed, when the user asked for that: the slot stays in
  // shell.json and the pill comes back the moment the router is up.
  visible: root.present && !(root.hideWhenStopped && root.stateName === "stopped")
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onBarChanged: injectPanel()
  onSettingsChanged: injectPanel()

  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    visible: false
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }

  // Single IPC target for the plugin, so the card can be driven from a script
  // or a Hyprland binding without a mouse:
  //   omarchy-shell nickol.inference toggle
  //   omarchy-shell nickol.inference start
  IpcHandler {
    target: "nickol.inference"

    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.togglePanel() }
    function refresh(): void { root.refresh() }
    function start(): void { root.act("start") }
    function stop(): void { root.act("stop") }
    function restart(): void { root.act("restart") }
    function status(): void {
      var p = root.panel
      if (p) p.showInTerminal("inference status")
    }
    function log(): void {
      var p = root.panel
      if (p) p.showInTerminal("inference log")
    }
  }

  // Grow-to-fit width reserve: the pill would otherwise shuffle the bar every
  // second as "33 t/s" becomes "home_agent".
  property real reservedWidth: 0
  onWidestPillChanged: reservedWidth = 0

  TextMetrics {
    id: pillMetrics
    font.family: root.bar ? root.bar.fontFamily : Style.font.family
    font.pixelSize: Style.font.body
    text: root.pillText
    onWidthChanged: if (width > root.reservedWidth) root.reservedWidth = width
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.pillText
    tooltipText: root.tooltip
    active: root.urgent || root.accent
    activeColor: root.urgent ? ((root.bar && root.bar.urgent) ? root.bar.urgent : Color.urgent)
      : root.warning ? Color.warning
      : root.accent ? Color.accent : Color.foreground
    foreground: (root.bar && root.bar.barForeground) ? root.bar.barForeground : Color.foreground
    onPressed: function (mouseButton) {
      if (mouseButton === Qt.MiddleButton) {
        var p = root.panel
        if (p) p.showInTerminal("inference status")
      } else {
        root.togglePanel()
      }
    }
  }
}
