import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// Ui/Button with the chrome that makes it read as a button: a border at rest,
// a tinted fill in the role color, and a dimmed inert state when disabled.
//
// `roleColor` drives the label, the border and the fill tint, so an urgent
// action looks urgent before anyone hovers it. `fillAlpha` is the only thing
// separating a primary action from a secondary one; leave it small, the kit's
// hover/fill tokens still do the press feedback.
//
// Ui/Button's MouseArea inherits `enabled` from the item, so a disabled button
// is genuinely inert; only the dimming is ours.
Button {
  id: control

  property color roleColor: Commons.Color.foreground
  property real fillAlpha: 0.13

  bordered: true
  focusable: true
  fontSize: Style.font.bodySmall
  iconSize: Style.font.title
  horizontalPadding: Style.space(10)
  verticalPadding: Style.space(7)

  foreground: control.enabled
    ? control.roleColor
    : Qt.darker(control.roleColor, 1.9)
  background: Util.alpha(control.roleColor, control.enabled ? control.fillAlpha : 0.05)
  accent: control.roleColor
  opacity: control.enabled ? 1.0 : 0.6

  Behavior on opacity {
    NumberAnimation { duration: Style.duration(120) }
  }
  Behavior on background {
    ColorAnimation { duration: Style.duration(120) }
  }
}
