#!/usr/bin/env bash
# Inside-container environment panel: listening ports, buran services, sessions.
# Sourced by the energiya dispatcher; built on the frozen panel-lib.sh engine.
# No container CLI inside — status comes from /proc and buran's flight.sh.
# Every helper returns 0: panel-lib evals commands under the dispatcher's
# `set -e`, so a failed probe must not kill the panel loop.

PANEL_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "${PANEL_DIR}/.." && pwd)"
source "${PANEL_DIR}/panel-lib.sh"

panel_listen_ports() {
  local hex dec ports=""
  while IFS= read -r hex; do
    [ -n "$hex" ] || continue
    dec="$(printf '%d' "0x$hex" 2>/dev/null)" || continue
    ports+="$dec "
  done < <(awk '$4 == "0A" { split($2, a, ":"); print a[2] }' /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort -u)
  ports="${ports% }"
  printf 'порты (LISTEN): %s\n' "${ports:-нет}"
  return 0
}

panel_services() {
  local flight="${ROOT}/../buran/bin/flight.sh"
  if [ -f "$flight" ]; then
    # Subshell: flight.sh sets ROOT/MODE and `set -u`; keep that out of the panel.
    (source "$flight" && status) || printf 'буран: статус недоступен\n'
  else
    printf 'буран: не в этой папке\n'
  fi
  return 0
}

panel_sessions() {
  local names count
  if ! command -v tmux >/dev/null 2>&1; then
    printf 'tmux: не установлен\n'
    return 0
  fi
  names="$(tmux ls -F '#S' 2>/dev/null || true)"
  if [ -n "$names" ]; then
    count="$(printf '%s\n' "$names" | wc -l)"
    printf 'tmux-сессии (%s): %s\n' "$count" "$(printf '%s' "$names" | tr '\n' ' ')"
  else
    printf 'tmux-сессии: нет\n'
  fi
  return 0
}

energiya_panel_header() {
  panel_listen_ports
  panel_services
  panel_sessions
  return 0
}

energiya_panel() {
  local actions buran="${ROOT}/../buran/bin/buran"
  actions=""
  if [ -f "$buran" ]; then
    actions+="$(printf 'пульт бурана — сервисы\tbash %q || true' "$buran")"$'\n'
  fi
  actions+="$(printf 'запустить pi\tPI_SKIP_VERSION_CHECK=1 pi || true')"$'\n'
  if compgen -G '/tmp/buran-*.log' >/dev/null 2>&1; then
    actions+="$(printf 'логи сервисов\ttail -F /tmp/buran-*.log || true')"$'\n'
  fi
  actions+="$(printf 'выход\t__quit__')"
  panel_run 'Энергия — окружение' 'energiya_panel_header' "$actions"
}
