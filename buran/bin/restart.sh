#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "${1:-}" in
  -h|--help)
    cat <<'EOF'
buran restart — перезапуск В ПОЛЁТЕ.

Останавливает и снова поднимает backend и frontend внутри контейнера.
Сам контейнер продолжает работать — не пересоздаётся и не останавливается.
Работает только внутри контейнера энергии.

usage: buran restart

Примеры:
  buran restart       # после правок в backend/src/** (tsx без watch)
EOF
    exit 0
    ;;
esac

source "$ROOT/bin/flight.sh"

stop
sleep 1
start_backend
start_frontend
