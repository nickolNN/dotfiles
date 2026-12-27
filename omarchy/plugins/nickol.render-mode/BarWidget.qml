import QtQuick
import Quickshell.Io
import qs.Commons as Commons
import qs.Ui

BarWidget {
  id: root
  moduleName: "nickol.render-mode"
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  property string renderMode: "gpu"
  property int freeVram: 0

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  Process {
    id: poll
    running: false
    command: ["/home/nickol/.local/bin/omarchy-shell-render", "info"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        const parts = text.trim().split(/\s+/);
        if (parts.length >= 1 && (parts[0] === "cpu" || parts[0] === "gpu"))
          root.renderMode = parts[0];
        if (parts.length >= 2) {
          const f = parseInt(parts[1], 10);
          if (!isNaN(f)) root.freeVram = f;
        }
      }
    }
  }

  Timer {
    interval: 5000
    running: true
    repeat: true
    triggeredOnStart: true
    onTriggered: if (!poll.running) poll.running = true
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.renderMode === "cpu" ? "CPU" : "GPU"
    active: root.renderMode === "cpu"
    tooltipText: root.renderMode === "cpu"
      ? strings.t("tooltip.cpu").arg(Commons.I18n.formatNumber(root.freeVram))
      : strings.t("tooltip.gpu").arg(Commons.I18n.formatNumber(root.freeVram))
    onPressed: function(mouseButton) {
      root.bar.run("omarchy-shell-render " + (root.renderMode === "cpu" ? "gpu" : "cpu"))
    }
  }
}