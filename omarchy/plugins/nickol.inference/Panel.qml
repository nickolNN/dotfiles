import QtQuick
import QtQuick.Layouts
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Ui
import "Model.js" as Model

// All plugin state lives here; BarWidget.qml only mirrors it into the pill.
// Loaded by BarWidget.qml, which injects bar / anchorItem / hostWidget and
// forwards open/close/toggle. IPC stays with the widget so the target is
// registered once.
Panel {
  id: root
  moduleName: "nickol.inference"
  manageIpc: false

  property var anchorItem: null
  property var hostWidget: null
  readonly property var barIdentity: hostWidget || root

  function switchPanel(direction) {
    if (root.bar && typeof root.bar.switchPanelFrom === "function")
      return root.bar.switchPanelFrom(root.barIdentity, direction)
    return false
  }

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  readonly property string pluginDir: Qt.resolvedUrl(".").toString().replace("file://", "")
  readonly property string unitName: Quickshell.env("INFERENCE_UNIT") || "llama-router"

  readonly property int pollMs: Math.max(500, root.setting("pollIntervalMs", 1000))
  readonly property int idlePollMs: Math.max(1000, root.setting("idlePollIntervalMs", 4000))
  readonly property bool showIcon: root.setting("showIcon", true) !== false
  readonly property bool showModel: root.setting("showModel", true) !== false
  readonly property bool showThroughput: root.setting("showThroughput", true) !== false
  readonly property bool hideWhenStopped: root.setting("hideWhenStopped", false) === true

  // ---- Readings. null means "not reported", which hides the row instead of
  // showing a made-up zero.
  property bool present: true
  property string active: "unknown"
  property string sub: "unknown"
  property string unitState: "unknown"
  property var pid: null
  property var uptimeS: null
  property bool healthy: false
  property var models: []
  property var resident: []
  property var tokS: null
  property var ppTokS: null
  property bool metricsLive: false
  property var logAgeS: null
  property var gpu: null
  property int port: 18080
  // Who owns the daemon. `unmanaged` is the case the unit cannot see: the
  // endpoint answers, the unit is inactive, and systemctl would lie.
  property bool unmanaged: false
  property string cli: ""
  property int unitPid: 0
  property int listenerPid: 0
  property int pidfilePid: 0
  property bool actionViaCli: false
  property bool stale: true
  property real lastSampleAt: 0

  // ---- What the user asked for and have not seen happen yet.
  property string pendingAction: ""
  property real pendingSince: 0
  property string lastError: ""

  readonly property string state: Model.stateOf(root)
  readonly property string stateLabel: strings.t("state." + state)
  readonly property string barText: Model.barText(root, {
    showModel: showModel, showThroughput: showThroughput
  })
  readonly property string barWidest: Model.barWidest({
    showModel: showModel, showThroughput: showThroughput
  })
  readonly property bool urgent: state === "failed" || lastError !== ""
  readonly property bool accent: state === "generating"
  // Running, but not through the unit: the pill marks it, the card explains it.
  readonly property bool warning: unmanaged
  readonly property bool busy: pendingAction !== ""

  readonly property string residentText: resident.length > 0
    ? Model.capText(resident.join(", "), 64) : strings.t("row.none")
  readonly property string promptText: Model.speedText(ppTokS) !== null
    ? Model.speedText(ppTokS) + " t/s" : strings.t("row.notmeasured")
  readonly property string genText: (Model.speedText(tokS) !== null ? Model.speedText(tokS) + " t/s" : strings.t("row.notmeasured"))
    + (metricsLive && state === "generating" ? "  \u25b8" : "")
  readonly property string uptimeText: Model.uptimeText(uptimeS) || "\u2014"
  readonly property string logText: {
    var age = Model.numOf(logAgeS)
    if (age === null) return strings.t("row.notmeasured")
    if (age < 60) return strings.t("row.seconds_ago").arg(age)
    return strings.t("row.minutes_ago").arg(Math.floor(age / 60))
  }
  readonly property string autostartText: unitState === "enabled"
    ? strings.t("state.ready") : strings.t("hint.autostart_off")
  readonly property string managedText: unmanaged
    ? strings.t("managed.foreign").replace("%1", pid === null ? "?" : String(pid))
    : healthy ? strings.t("managed.systemd") : strings.t("row.none")
  readonly property bool running: healthy || active === "active"
    || active === "activating" || active === "deactivating"
  readonly property string metaText: "127.0.0.1:" + port
    + (pid !== null ? "  \u00b7  pid " + pid : "")

  // Reading the card costs NVML: ~50 ms of CPU per poll, and a GSP round trip
  // that wakes the GPU. Pay for it only when the numbers are wanted (the card
  // is open) or when the GPU is certainly busy (a model is resident).
  readonly property bool wantGpu: root.opened || root.busy
    || (root.resident ? root.resident.length > 0 : false)

  // As fast as the state can actually change, no faster: a stopped router does
  // not need four polls a minute forever.
  readonly property int pollInterval: {
    if (root.opened || root.busy) return root.pollMs
    var st = root.state
    if (st === "generating") return 2000
    if (st === "ready" || st === "waking" || st === "starting") return Math.min(root.idlePollMs, 3000)
    return Math.max(root.idlePollMs, 20000)
  }

  readonly property var rows: {
    var g = gpu || {}
    var list = []
    list.push({ label: strings.t("row.model"), value: residentText })
    list.push({ label: strings.t("row.managed"), value: managedText, warn: unmanaged })
    list.push({ label: strings.t("row.generation"), value: genText })
    list.push({ label: strings.t("row.prompt"), value: promptText })
    list.push({ label: strings.t("row.uptime"), value: uptimeText })
    list.push({ label: strings.t("row.log"), value: logText })
    list.push({ label: strings.t("row.autostart"), value: autostartText })
    if (Model.numOf(g.vram_used) !== null)
      list.push({ label: strings.t("row.vram"),
                  value: Model.mib(g.vram_used) + " / " + Model.mib(g.vram_total) })
    if (Model.numOf(g.util) !== null)
      list.push({ label: strings.t("row.gpu_load"), value: Model.percent(g.util) })
    if (Model.numOf(g.power_w) !== null)
      list.push({ label: strings.t("row.power"), value: Model.watts(g.power_w) })
    if (Model.numOf(g.temp_c) !== null)
      list.push({ label: strings.t("row.gpu_temp"), value: Model.celsius(g.temp_c) })
    return list
  }

  function applySample(raw) {
    var text = String(raw || "").trim()
    if (text === "" || text.charAt(0) !== "{") { root.stale = true; return }
    var d
    try { d = JSON.parse(text) } catch (e) { root.stale = true; return }
    if (!d) { root.stale = true; return }

    root.present = d.present !== false
    root.active = Model.capText(d.active, 16) || "unknown"
    root.sub = Model.capText(d.sub, 16) || "unknown"
    root.unitState = Model.capText(d.enabled, 16) || "unknown"
    root.pid = Model.numOf(d.pid)
    root.uptimeS = Model.numOf(d.uptime_s)
    root.healthy = d.healthy === true
    root.unmanaged = Model.unmanaged(d)
    root.cli = Model.capText(d.cli, 160) || ""
    root.unitPid = Model.numOf(d.unit_pid) || 0
    root.listenerPid = Model.numOf(d.listener) || 0
    root.pidfilePid = Model.numOf(d.pidfile) || 0
    root.metricsLive = d.metrics === true
    root.logAgeS = Model.numOf(d.log_age_s)
    if (Model.numOf(d.port) !== null) root.port = Model.numOf(d.port)
    root.gpu = (d.gpu && typeof d.gpu === "object") ? d.gpu : null
    root.models = (d.models || []).slice(0, 40).map(function (m) {
      return { name: Model.capText(m.name, Model.NAME_MAX),
               status: Model.capText(m.status, 16) || "unknown" }
    })
    root.resident = (d.resident || []).slice(0, 4).map(function (n) {
      return Model.capText(n, Model.NAME_MAX)
    })
    root.tokS = Model.numOf(d.tok_s)
    root.ppTokS = Model.numOf(d.pp_tok_s)
    root.stale = false
    root.lastSampleAt = Date.now()

    // An action is done as far as the bar cares once the router reports the
    // state it was meant to reach; failures surface through lastError instead.
    // Keyed on the endpoint, not on the unit: after a CLI stop the unit was
    // already "inactive" long before the daemon let go of the port.
    if (pendingAction === "start" && root.healthy) pendingAction = ""
    else if (pendingAction === "stop" && !root.healthy && root.state === "stopped") pendingAction = ""
    else if (pendingAction === "restart" && root.healthy
             && Model.numOf(root.uptimeS) !== null && root.uptimeS < 120) pendingAction = ""
  }

  function refresh() {
    statusProc.command = [root.pluginDir + "bin/inference-status"]
      .concat(root.wantGpu ? ["--gpu"] : [])
    if (!statusProc.running) statusProc.running = true
  }

  // Opening the card should show today's numbers, not the ones from 20 s ago.
  onOpenedChanged: root.refresh()

  function act(kind) {
    if (pendingAction !== "") return
    if (kind !== "start" && kind !== "stop" && kind !== "restart") return
    pendingAction = kind
    pendingSince = Date.now()
    // A daemon systemd does not track cannot be stopped by it: the unit is
    // already inactive, so `systemctl stop` succeeds and leaves the port and
    // 11 GB of VRAM held by the process group. The CLI owns logs/router.pid.
    root.actionViaCli = root.unmanaged && kind !== "start" && root.cli !== ""
    actionProc.command = root.actionViaCli
      ? [root.cli, "router", kind]
      : ["systemctl", "--user", kind, unitName]
    actionProc.running = true
  }

  function showInTerminal(command) {
    termProc.command = ["omarchy-launch-floating-terminal-with-presentation", command]
    termProc.running = true
  }

  // ------------------------------------------------------------ live readings
  Process {
    id: statusProc
    command: [root.pluginDir + "bin/inference-status"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.applySample(String(this.text))
    }
  }

  Process {
    id: actionProc
    stdout: StdioCollector { waitForEnd: true; onStreamFinished: function() {} }
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var t = String(this.text || "").trim()
        if (t !== "") root.lastError = Model.capText(t, 120)
      }
    }
    onRunningChanged: if (!running) Qt.callLater(root.refresh)
  }

  Process {
    id: termProc
    stdout: StdioCollector { waitForEnd: true; onStreamFinished: function() {} }
  }

  // Poll fast while the card is open, slowly enough to be free otherwise.
  Timer {
    interval: root.pollInterval
    running: true
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }

  // A stalled probe must not wedge polling, and a stuck action must not keep
  // the spinner alive forever.
  Timer {
    interval: 1000
    running: true
    repeat: true
    onTriggered: {
      var now = Date.now()
      if (statusProc.running && now - root.lastSampleAt > 6000) statusProc.running = false
      if (root.pendingAction !== "" && now - root.pendingSince > 30000) root.pendingAction = ""
      if (root.lastError !== "" && root.active === "active" && root.healthy) root.lastError = ""
    }
  }

  KeyboardPanel {
    id: panel
    anchorItem: root.anchorItem
    owner: root.barIdentity
    bar: root.bar
    open: root.opened
    focusTarget: keyCatcher
    contentWidth: panel.fittedContentWidth(Style.space(360))
    contentHeight: panel.fittedContentHeight(column.implicitHeight, Style.space(520))

    PanelKeyCatcher {
      id: keyCatcher
      anchors.fill: parent
      onCloseRequested: root.close()
      onTabRequested: function (direction) { root.switchPanel(direction) }

      Flickable {
        id: flick
        anchors.fill: parent
        contentWidth: width
        contentHeight: column.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        flickableDirection: Flickable.VerticalFlick
        interactive: contentHeight > height

        Column {
          id: column
          width: flick.width
          spacing: Style.space(10)
          opacity: root.stale ? 0.6 : 1.0

          PanelHero {
            width: parent.width
            title: strings.t("panel.title")
            meta: root.stateLabel + (root.stale ? "  \u00b7  " + strings.t("hint.stale") : "")
            detail: root.barText === "" ? root.stateLabel : root.barText
            foreground: root.barForeground
          }

          // ---------- Actions ----------
          // Labels, not glyphs alone: what a control does has to be readable
          // before anyone hovers it. The three state-changing actions are
          // filled and share the top row; the read-only helpers sit below
          // with barely any fill, so the weight order is visible too.
          Column {
            width: parent.width
            spacing: Style.space(7)

            RowLayout {
              width: parent.width
              spacing: Style.spacing.controlGap

              ActionButton {
                Layout.fillWidth: true
                iconText: "󰐊"
                text: strings.t("btn.start")
                tooltipText: strings.t("tip.start")
                roleColor: Color.accent
                fillAlpha: 0.17
                iconSpinning: root.pendingAction === "start"
                enabled: !root.busy && !root.running
                onClicked: root.act("start")
              }

              ActionButton {
                Layout.fillWidth: true
                iconText: "󰓢"
                text: strings.t("btn.restart")
                tooltipText: strings.t("tip.restart")
                roleColor: Color.accent
                fillAlpha: 0.11
                iconSpinning: root.pendingAction === "restart"
                enabled: !root.busy && root.running
                onClicked: root.act("restart")
              }

              ActionButton {
                Layout.fillWidth: true
                iconText: "󰑕"
                roleColor: root.running ? Color.urgent : root.barForeground
                fillAlpha: 0.17
                iconSpinning: root.pendingAction === "stop"
                enabled: !root.busy && root.running
                text: root.unmanaged ? strings.t("btn.stop_proc") : strings.t("btn.stop")
                tooltipText: root.unmanaged
                  ? strings.t("tip.stop.foreign").replace("%1",
                      String(root.listenerPid || root.pidfilePid || root.pid || "?"))
                  : strings.t("tip.stop")
                onClicked: root.act("stop")
              }
            }

            RowLayout {
              width: parent.width
              spacing: Style.spacing.controlGap

              ActionButton {
                Layout.fillWidth: true
                iconText: "󰑓"
                text: strings.t("btn.refresh")
                tooltipText: strings.t("tip.refresh")
                roleColor: root.barForeground
                fillAlpha: 0.06
                onClicked: root.refresh()
              }

              ActionButton {
                Layout.fillWidth: true
                iconText: "󰒆"
                text: strings.t("btn.status")
                tooltipText: strings.t("tip.status")
                roleColor: root.barForeground
                fillAlpha: 0.06
                onClicked: root.showInTerminal("inference status")
              }

              ActionButton {
                Layout.fillWidth: true
                iconText: "󰈰"
                text: strings.t("btn.log")
                tooltipText: strings.t("tip.log")
                roleColor: root.barForeground
                fillAlpha: 0.06
                onClicked: root.showInTerminal("inference log")
              }
            }
          }

          Text {
            visible: root.busy || root.lastError !== "" || root.unmanaged
            width: parent.width
            textFormat: Text.PlainText
            elide: Text.ElideRight
            text: root.lastError !== "" ? root.lastError
              : root.pendingAction === "stop"
                ? (root.actionViaCli ? strings.t("hint.stopping_cli")
                                     : strings.t("hint.stopping"))
                : root.pendingAction === "restart" ? strings.t("hint.restarting")
                : root.pendingAction === "start" ? strings.t("hint.starting")
                : root.unmanaged ? strings.t("hint.unmanaged") : ""
            color: root.lastError !== "" ? Color.urgent
                                         : root.unmanaged ? Color.warning : root.barForeground
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            opacity: 0.85
          }

          PanelSeparator { width: parent.width }

          // ---------- Readings ----------
          Repeater {
            model: root.rows
            delegate: Row {
              width: column.width
              spacing: Style.space(8)

              Text {
                width: Math.round(column.width * 0.46)
                textFormat: Text.PlainText
                elide: Text.ElideRight
                text: modelData.label
                color: root.barForeground
                opacity: 0.65
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
              Text {
                width: column.width - parent.children[0].width - Style.space(8)
                textFormat: Text.PlainText
                horizontalAlignment: Text.AlignRight
                elide: Text.ElideRight
                text: modelData.value
                color: root.barForeground
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
            }
          }

          PanelSeparator { width: parent.width }

          PanelSectionHeader {
            width: parent.width
            text: strings.t("row.models").arg(root.resident.length).arg(root.models.length)
            foreground: root.barForeground
          }

          Repeater {
            model: root.models
            delegate: Row {
              width: column.width
              spacing: Style.space(8)

              Rectangle {
                anchors.verticalCenter: parent.verticalCenter
                width: Style.space(6)
                height: width
                radius: width / 2
                color: modelData.status === "loaded" ? Color.accent : "transparent"
                border.width: 1
                border.color: modelData.status === "loaded"
                  ? color : Qt.alpha(root.barForeground, 0.4)
              }
              Text {
                width: column.width - parent.children[0].width - Style.space(8)
                textFormat: Text.PlainText
                elide: Text.ElideMiddle
                text: modelData.name
                color: root.barForeground
                opacity: modelData.status === "loaded" ? 1.0 : 0.6
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }
            }
          }
        }
      }
    }
  }
}
