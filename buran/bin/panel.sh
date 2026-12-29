#!/usr/bin/env bash
# Interactive flight panel for buran — inside the energi container only.
# Sourced by bin/buran (no args). Engine: the shared fzf panel lib in
# energ/bin/panel-lib.sh (frozen contract panel_run TITLE HEADER_CMD ACTIONS).
# Missing lib → fall back to help. Every helper returns 0.

ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

buran_panel_header() {
  bash "$ROOT/bin/telemetry.sh" 2>/dev/null
  local log_dir="${BURAN_LOG_DIR:-/tmp}"
  printf '── backend log (последние 8 строк) ──\n'
  tail -n 8 "$log_dir/buran-backend.log" 2>/dev/null || true
}

buran_panel_orbit() { bash "$ROOT/bin/buran" orbit || true; }
buran_panel_restart() { bash "$ROOT/bin/buran" restart || true; }
buran_panel_analog() { bash "$ROOT/bin/buran" analog || true; }

buran_panel_land() {
  printf 'Посадка остановит сервисы. Продолжить? [y/N] '
  local answer
  read -r answer </dev/tty || return 0
  case "$answer" in
    y|Y|yes|YES|да|ДА) bash "$ROOT/bin/buran" land || true ;;
    *) echo "посадка отменена." ;;
  esac
}

buran_panel_logs() {
  local log_dir="${BURAN_LOG_DIR:-/tmp}"
  tail -F "$log_dir/buran-backend.log" "$log_dir/buran-frontend.log" "$log_dir/buran-backend.mem.log" || true
}

buran_panel_dock() { bash "$ROOT/bin/buran" dock || true; }

buran_panel() {
  local lib="$ROOT/../energ/bin/panel-lib.sh"
  if [ ! -f "$lib" ]; then
    bash "$ROOT/bin/buran" -h
    return 0
  fi
  source "$lib"

  local actions
  actions="$(printf '%s\t%s\n' \
    'orbit — взлёт' 'buran_panel_orbit' \
    'restart — перезапуск в полёте' 'buran_panel_restart' \
    'land — посадка' 'buran_panel_land' \
    'telemetry -f — живые логи' 'buran_panel_logs' \
    'analog — облёт аналога' 'buran_panel_analog' \
    'dock — войти (pi-агент)' 'buran_panel_dock' \
    'exit' '__quit__')"

  panel_run 'Буран — пульт полёта' 'buran_panel_header' "$actions"
}