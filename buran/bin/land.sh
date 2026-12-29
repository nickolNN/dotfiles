#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "${1:-}" in
  -h|--help)
    cat <<'EOF'
buran land — посадка.

Работает только внутри контейнера энергии: останавливает сервисы
(backend+frontend, flight.sh). Сам контейнер не трогается.

usage: buran land

Примеры:
  buran land          # стоп сервисов внутри контейнера
EOF
    exit 0
    ;;
esac

source "$ROOT/bin/flight.sh"

stop
echo "контейнер садится с хоста: energiya abort (все контейнеры энергии) либо docker stop/rm <имя>"
