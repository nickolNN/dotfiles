#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/bin/flight.sh"

case "${1:-}" in
  -h|--help)
    cat <<'EOF'
buran telemetry — статус полёта.

Без аргументов: режим, состояние портов backend/frontend, супервизор,
пути логов. -f: следить за логами backend, frontend и памяти (tail -F).
Работает только внутри контейнера энергии.

usage: buran telemetry [-f]

Примеры:
  buran telemetry
  buran telemetry -f
EOF
    exit 0
    ;;
  "")
    status
    ;;
  -f)
    exec tail -F "$BACKEND_LOG" "$FRONTEND_LOG" "$BACKEND_MEM_LOG"
    ;;
  *)
    echo "usage: buran telemetry [-f]" >&2
    exit 1
    ;;
esac
