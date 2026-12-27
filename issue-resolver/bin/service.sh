#!/usr/bin/env bash
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="${IR_MODE:-local}"
PID_DIR="${IR_PID_DIR:-/tmp}"
LOG_DIR="${IR_LOG_DIR:-/tmp}"
BACKEND_PID="$PID_DIR/ir-backend.pid"
BACKEND_CHILD_PID="$PID_DIR/ir-backend-child.pid"
FRONTEND_PID="$PID_DIR/ir-frontend.pid"
BACKEND_LOG="$LOG_DIR/ir-backend.log"
FRONTEND_LOG="$LOG_DIR/ir-frontend.log"
BACKEND_MEM_LOG="/tmp/ir-backend.mem.log"
BACKEND_PORT="${IR_BACKEND_PORT:-8080}"
FRONTEND_PORT="${IR_FRONTEND_PORT:-5173}"

export_run_env() {
  if [ "$MODE" = "local" ]; then
    export ISSUE_RESOLVER_LOCAL=1
    unset ISSUE_RESOLVER_USE_REAL DOCKER_SOCKET 2>/dev/null || true
  else
    export ISSUE_RESOLVER_USE_REAL=1
    export DOCKER_SOCKET="${DOCKER_SOCKET:-/var/run/docker.sock}"
    unset ISSUE_RESOLVER_LOCAL 2>/dev/null || true
  fi
}

is_port_open() {
  local port="$1"
  local hex
  hex="$(printf '%04X' "$port" 2>/dev/null)"
  awk -v h="$hex" '
    { split($2, a, ":"); if ($4 == "0A" && a[2] == h) found = 1 }
    END { exit !found }
  ' /proc/net/tcp /proc/net/tcp6 2>/dev/null
}

supervise_backend() {
  cd "$ROOT/backend" || exit 1
  export_run_env
  local delay=1 child='' started uptime code
  trap 'kill "${child:-}" 2>/dev/null || true; exit 0' TERM INT
  while true; do
    started=$SECONDS
    NODE_OPTIONS="--max-old-space-size=4096 --heapsnapshot-near-heap-limit=1" \
      PORT="$BACKEND_PORT" npm run start >>"$BACKEND_LOG" 2>&1 &
    child=$!
    echo "$child" >"$BACKEND_CHILD_PID"
    wait "$child"
    code=$?
    uptime=$((SECONDS - started))
    if [ "$uptime" -ge 60 ]; then delay=1; fi
    printf '=== backend pid %s exited code=%s uptime=%ss — restart in %ss ===\n' \
      "$child" "$code" "$uptime" "$delay" >>"$BACKEND_LOG"
    sleep "$delay" &
    wait $!
    if [ "$delay" -lt 8 ]; then delay=$((delay * 2)); fi
  done
}

start_backend() {
  if is_port_open "$BACKEND_PORT"; then
    echo "backend уже слушает :$BACKEND_PORT — пропускаю."
    return 0
  fi
  cd "$ROOT/backend" || {
    echo "нет $ROOT/backend" >&2
    return 1
  }

  export_run_env
  : >"$BACKEND_LOG"
  nohup bash "$ROOT/bin/service.sh" __supervise-backend >>"$BACKEND_LOG" 2>&1 &
  echo $! >"$BACKEND_PID"
  echo "backend  → :$BACKEND_PORT (supervisor pid $(cat "$BACKEND_PID")) [$MODE]"
}

start_frontend() {
  if is_port_open "$FRONTEND_PORT"; then
    echo "frontend уже слушает :$FRONTEND_PORT — пропускаю."
    return 0
  fi

  local nm="$ROOT/frontend/node_modules"
  if [ -d "$nm" ]; then
    local has_real
    has_real="$(find "$nm" -maxdepth 1 ! -name node_modules ! -name '.vite' ! -name '.vite-temp' -print -quit 2>/dev/null)"
    if [ -z "$has_real" ]; then
      echo "  (чищу пустую frontend/node_modules — блокирует hoist-резолв)"
      rm -rf "$nm"
    fi
  fi

  cd "$ROOT/frontend" || {
    echo "нет $ROOT/frontend" >&2
    return 1
  }
  nohup npx vite --host 0.0.0.0 --port "$FRONTEND_PORT" \
    >"$FRONTEND_LOG" 2>&1 &
  echo $! >"$FRONTEND_PID"
  echo "frontend → :$FRONTEND_PORT (pid $(cat "$FRONTEND_PID"))"
}

kill_by_pid() {
  local pidfile="$1"
  if [ -f "$pidfile" ]; then
    local pid
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
  fi
}

stop() {
  kill_by_pid "$FRONTEND_PID"
  pkill -f '[v]ite --host 0.0.0.0' 2>/dev/null || true

  kill_by_pid "$BACKEND_PID"
  kill_by_pid "$BACKEND_CHILD_PID"
  pkill -f '[t]sx src/server.ts' 2>/dev/null || true

  echo "остановлено (backend :$BACKEND_PORT, frontend :$FRONTEND_PORT)"
}

status() {
  printf 'mode: %s\n' "$MODE"
  if is_port_open "$BACKEND_PORT"; then echo "backend  :$BACKEND_PORT — UP"; else echo "backend  :$BACKEND_PORT — down"; fi
  if is_port_open "$FRONTEND_PORT"; then echo "frontend :$FRONTEND_PORT — UP"; else echo "frontend :$FRONTEND_PORT — down"; fi
  local sup
  sup="$(cat "$BACKEND_PID" 2>/dev/null || true)"
  if [ -n "${sup:-}" ] && kill -0 "$sup" 2>/dev/null; then
    echo "supervisor: pid $sup — жив (автоперезапуск backend, backoff 1→2→4→8 с)"
  else
    echo "supervisor: не запущен"
  fi
  printf 'логи: %s, %s, %s\n' "$BACKEND_LOG" "$FRONTEND_LOG" "$BACKEND_MEM_LOG"
}

case "${1:-}" in
start)
  start_backend
  start_frontend
  echo
  echo "Извне контейнера (на хосте): agent-fwd up ${FRONTEND_PORT}:${FRONTEND_PORT}"
  echo "логи: $BACKEND_LOG, $FRONTEND_LOG"
  ;;
stop) stop ;;
__supervise-backend) supervise_backend ;;
restart)
  stop
  sleep 1
  start_backend
  start_frontend
  ;;
status) status ;;
*)
  echo "usage: $0 {start|stop|restart|status}" >&2
  exit 2
  ;;
esac
