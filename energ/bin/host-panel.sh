#!/usr/bin/env bash
# Host control panels. Host dependencies are docker + zsh ONLY: the menu is a
# pure-zsh TUI selector (zsh-menu.zsh — themed, arrow keys + type-to-filter),
# with the original bash menu kept as a fallback for a host without zsh. fzf
# and everything else live INSIDE the container (energ/bin/panel.sh panel_run).
# Sourced by BOTH host dispatchers:
#   energiya no-args (host) -> energiya_host_panel "$PWD"  energiya  (this folder)
#   buran    no-args (host) -> energiya_host_panel "$REPO" buran     (dotfiles)
# Hard separation: energiya panel = CONTAINER (carrier); buran panel = FLIGHT
# (apparatus inside). They do not mix actions. Linked: buran -> its energiya (e);
# energiya -> buran when buran lives in that folder (b).
# Vertical menu: arrow keys + Enter (bash >= 4), or type a number/letter (any
# bash). q quits the WHOLE panel (exit), never bounces back to a parent menu.
# Orchestrates docker ONLY — buran logic runs inside via docker exec, never here.

PANEL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BURAN_INSIDE="/home/agent/workspace/buran/bin/buran"

host_panel_repo_root() {
  (cd -P "${PANEL_DIR}/../.." && pwd)
}

host_panel_container() {
  bash "${PANEL_DIR}/callsign.sh" "$1" 2>/dev/null || true
}

host_panel_state() {
  docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || true
}

host_panel_running() {
  [ "$(host_panel_state "$1")" = "running" ]
}

host_panel_has_buran() {
  [ -d "$1/buran/bin" ]
}

host_panel_need_running() {
  if host_panel_running "$1"; then
    return 0
  fi
  printf '✗ контейнер не запущен — сначала подними энергию (панель энергии).\n'
  return 1
}

host_panel_state_line() {
  local state
  state="$(host_panel_state "$1")"
  case "$state" in
  running) printf 'Состояние: запущен\n' ;;
  "") printf 'Состояние: нет контейнера\n' ;;
  *) printf 'Состояние: %s\n' "$state" ;;
  esac
  return 0
}

host_panel_header() {
  local folder="$1" c="$2" mode="$3" fwd
  if [ "$mode" = buran ]; then
    printf 'Буран — полёт (контейнер dotfiles)\n'
    printf 'Контейнер: %s\n' "$c"
    host_panel_state_line "$c"
    if host_panel_running "$c"; then
      docker exec "$c" bash "$BURAN_INSIDE" telemetry 2>/dev/null | sed -n '2,4p' || true
    fi
  else
    printf 'Энергия — контейнер (%s)\n' "$(basename "$folder")"
    printf 'Контейнер: %s\n' "$c"
    host_panel_state_line "$c"
    if host_panel_running "$c"; then
      fwd="$(docker ps --filter "name=${c}-fwd-" --format '{{.Names}}' 2>/dev/null | wc -l | tr -d ' ')"
      printf 'Пробросы портов: %s\n' "${fwd:-0}"
    fi
  fi
  return 0
}

host_panel_launch() {
  bash "${PANEL_DIR}/launch.sh" --no-pi "$1" || true
  return 0
}

# Launch with the host's local inference (llama.cpp :18080) reachable inside.
# Linux: host networking — 127.0.0.1:18080 works even when llama.cpp binds
# loopback only. macOS: Docker Desktop's host.docker.internal already forwards
# to the Mac's loopback, so a plain launch is enough (--network-host would
# enter the VM's namespace, not macOS's).
host_panel_launch_inference() {
  local folder="$1" c="$2" os net ans
  local args=(--no-pi)
  os="$(uname -s)"
  if [ "$os" != Darwin ]; then
    args+=(--network-host)
    net="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$c" 2>/dev/null || true)"
    if [ -n "$net" ] && [ "$net" != host ] && host_panel_running "$c"; then
      printf '⚠ сеть %s → host: пересоздание контейнера убьёт агентов внутри.\n' "$net"
      read -r -p 'пересоздать? [y/N] ' ans || return 0
      case "$ans" in
      [yY] | [yY][eE][sS]) args+=(--recreate) ;;
      *) return 0 ;;
      esac
    fi
  fi
  bash "${PANEL_DIR}/launch.sh" "${args[@]}" "$folder" || true
  if [ "$os" = Darwin ]; then
    printf 'Инференс хоста внутри: http://host.docker.internal:18080\n'
  else
    printf 'Инференс хоста внутри: http://127.0.0.1:18080 (сеть хоста — работает, даже если llama.cpp слушает только loopback)\n'
  fi
  return 0
}

host_panel_console() {
  host_panel_need_running "$1" || return 0
  docker exec -it -w /home/agent/workspace "$1" bash -l || true
  return 0
}

host_panel_forward() {
  local folder="$1" c="$2" ports
  host_panel_need_running "$c" || return 0
  read -r -p 'порт(ы) HOST:GUEST (напр. 5173:5173): ' ports || return 0
  [ -n "$ports" ] || return 0
  # shellcheck disable=SC2086
  bash "${PANEL_DIR}/channel.sh" -f "$folder" up $ports || true
  return 0
}

host_panel_stop() {
  if [ -z "$(host_panel_state "$1")" ]; then
    printf '✗ контейнера нет — нечего останавливать.\n'
    return 0
  fi
  docker stop "$1" || true
  return 0
}

host_panel_status() {
  local c="$1"
  docker ps -a --filter ancestor=energiya --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' || true
  if host_panel_running "$c"; then
    printf '\nПробросы (%s):\n' "$c"
    docker ps --filter "name=${c}-fwd-" --format '{{.Names}}\t{{.Status}}' || true
  fi
  return 0
}

host_panel_orbit() {
  host_panel_need_running "$1" || return 0
  docker exec "$1" bash "$BURAN_INSIDE" orbit || true
  return 0
}

host_panel_restart() {
  host_panel_need_running "$1" || return 0
  docker exec "$1" bash "$BURAN_INSIDE" restart || true
  return 0
}

host_panel_land() {
  host_panel_need_running "$1" || return 0
  docker exec "$1" bash "$BURAN_INSIDE" land || true
  return 0
}

host_panel_telemetry() {
  host_panel_need_running "$1" || return 0
  docker exec "$1" bash "$BURAN_INSIDE" telemetry || true
  return 0
}

host_panel_analog() {
  host_panel_need_running "$1" || return 0
  docker exec -it "$1" bash "$BURAN_INSIDE" analog || true
  return 0
}

host_panel_flight() {
  host_panel_need_running "$1" || return 0
  docker exec -it -w /home/agent/workspace/buran "$1" bash "$BURAN_INSIDE" || true
  return 0
}

MENU_FOLDER=""
MENU_CONTAINER=""
MENU_MODE=energiya
MENU_SEL=0
MENU_CHOICE=""
MENU_KEYS=()
MENU_LABELS=()

panel_header_fn() {
  host_panel_header "$MENU_FOLDER" "$MENU_CONTAINER" "$MENU_MODE"
}

panel_draw() {
  printf '\033[2J\033[H'
  panel_header_fn
  printf '\n'
  local i
  for i in "${!MENU_KEYS[@]}"; do
    if [ "$i" -eq "$MENU_SEL" ]; then
      printf ' \033[7m %s) %s \033[0m\n' "${MENU_KEYS[$i]}" "${MENU_LABELS[$i]}"
    else
      printf '   %s) %s\n' "${MENU_KEYS[$i]}" "${MENU_LABELS[$i]}"
    fi
  done
  printf '\n ↑/↓ — навигация · Enter — выбрать · номер/буква — сразу · q — выход\n'
}

panel_read_key() {
  # One raw keystroke via stty + dd — works on bash 3.2 (no `read -n` needed).
  # Sets PANEL_KEY to up|down|left|right|enter|esc or the literal character.
  local saved k rest
  PANEL_KEY=""
  saved="$(stty -g 2>/dev/null)"
  stty -icanon -echo min 1 time 0 2>/dev/null
  k="$(dd bs=1 count=1 2>/dev/null)"
  if [ "$k" = $'\033' ]; then
    stty -icanon -echo min 0 time 1 2>/dev/null
    rest="$(dd bs=1 count=2 2>/dev/null)"
    case "$rest" in
    '[A') PANEL_KEY=up ;;
    '[B') PANEL_KEY=down ;;
    '[C') PANEL_KEY=right ;;
    '[D') PANEL_KEY=left ;;
    *) PANEL_KEY=esc ;;
    esac
  elif [ -z "$k" ]; then
    PANEL_KEY=enter
  else
    PANEL_KEY="$k"
  fi
  [ -n "$saved" ] && stty "$saved" 2>/dev/null
  return 0
}

panel_key() {
  MENU_CHOICE=""
  local i
  panel_read_key
  case "$PANEL_KEY" in
  up) MENU_SEL=$(((MENU_SEL - 1 + ${#MENU_KEYS[@]}) % ${#MENU_KEYS[@]})) ;;
  down) MENU_SEL=$(((MENU_SEL + 1) % ${#MENU_KEYS[@]})) ;;
  enter) MENU_CHOICE="${MENU_KEYS[$MENU_SEL]}" ;;
  esc | q | Q) MENU_CHOICE=q ;;
  *)
    for i in "${!MENU_KEYS[@]}"; do
      if [ "${MENU_KEYS[$i]}" = "$PANEL_KEY" ]; then
        MENU_SEL=$i
        MENU_CHOICE="$PANEL_KEY"
        break
      fi
    done
    ;;
  esac
}

panel_pause() {
  printf '\n↵ продолжить… '
  panel_read_key
}

panel_loop() {
  local dispatch="$1"
  if command -v zsh >/dev/null 2>&1; then
    panel_loop_zsh "$dispatch"
  else
    panel_loop_bash "$dispatch"
  fi
}

# Host TUI: zsh renders the menu and returns the chosen key; bash dispatches it.
# The frozen MENU_KEYS / MENU_LABELS / dispatch contract is unchanged — zsh is
# only the UI half. Header is re-evaluated each loop and passed in for live status.
panel_loop_zsh() {
  local dispatch="$1" title header actions choice i
  title="энергия"
  [ "$MENU_MODE" = buran ] && title="буран"
  while true; do
    header="$(panel_header_fn 2>&1)"
    actions=""
    for i in "${!MENU_KEYS[@]}"; do
      actions+="${MENU_KEYS[$i]}"$'\t'"${MENU_LABELS[$i]}"$'\n'
    done
    choice="$(zsh "${PANEL_DIR}/zsh-menu.zsh" "$title" "$header" "$actions")"
    case "$choice" in
    "" | q | Q) exit 0 ;;
    *)
      "$dispatch" "$choice"
      MENU_CONTAINER="$(host_panel_container "$MENU_FOLDER")"
      panel_pause
      ;;
    esac
  done
}

# Fallback: original bash menu for a host without zsh.
panel_loop_bash() {
  local dispatch="$1"
  while true; do
    panel_draw
    panel_key
    case "$MENU_CHOICE" in
    "") continue ;;
    q | Q) exit 0 ;;
    *)
      "$dispatch" "$MENU_CHOICE"
      MENU_CONTAINER="$(host_panel_container "$MENU_FOLDER")"
      panel_pause
      ;;
    esac
  done
}

energiya_dispatch() {
  case "$1" in
  1) host_panel_launch "$MENU_FOLDER" ;;
  2) host_panel_console "$MENU_CONTAINER" ;;
  3) host_panel_forward "$MENU_FOLDER" "$MENU_CONTAINER" ;;
  4) host_panel_stop "$MENU_CONTAINER" ;;
  5) host_panel_status "$MENU_CONTAINER" ;;
  i) host_panel_launch_inference "$MENU_FOLDER" "$MENU_CONTAINER" ;;
  b) energiya_host_panel "$(host_panel_repo_root)" buran ;;
  esac
}

buran_dispatch() {
  case "$1" in
  1) host_panel_orbit "$MENU_CONTAINER" ;;
  2) host_panel_restart "$MENU_CONTAINER" ;;
  3) host_panel_land "$MENU_CONTAINER" ;;
  4) host_panel_telemetry "$MENU_CONTAINER" ;;
  5) host_panel_analog "$MENU_CONTAINER" ;;
  6) host_panel_flight "$MENU_CONTAINER" ;;
  e) energiya_host_panel "$(host_panel_repo_root)" energiya ;;
  esac
}

energiya_host_panel() {
  local folder="$1" mode="${2:-energiya}"
  if ! command -v docker >/dev/null 2>&1; then
    printf '✗ docker недоступен — панель управления требует docker.\n' >&2
    return 1
  fi
  MENU_FOLDER="$folder"
  MENU_MODE="$mode"
  MENU_CONTAINER="$(host_panel_container "$folder")"
  MENU_SEL=0
  if [ "$mode" = buran ]; then
    MENU_KEYS=(1 2 3 4 5 6 e q)
    MENU_LABELS=('поднять буран (orbit)' 'перезапустить (restart)' 'посадка (land)' 'телеметрия' 'облёт аналога (analog)' 'пульт бурана внутри' 'панель энергии (dotfiles)' 'выход')
    panel_loop buran_dispatch
  else
    MENU_KEYS=(1 2 3 4 5 i)
    MENU_LABELS=('поднять энергию' 'войти в консоль контейнера' 'прокинуть порт' 'остановить контейнер' 'статус контейнера' 'поднять энергию + инференс хоста (llama.cpp :18080)')
    if host_panel_has_buran "$folder"; then
      MENU_KEYS+=(b)
      MENU_LABELS+=('пульт бурана (dotfiles)')
    fi
    MENU_KEYS+=(q)
    MENU_LABELS+=('выход')
    panel_loop energiya_dispatch
  fi
}
