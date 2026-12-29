#!/usr/bin/env bash
set -euo pipefail

# Stop and remove every container created from the energiya
# image (one per directory launched via energiya launch/dock).
#
#   energiya abort [--prune-deps]
#
# Containers are disposable and node_modules lives in a per-folder named
# volume, so a plain stop keeps the installed dependency trees. Pass
# --prune-deps to throw them away too and force a clean reinstall next spawn.

usage() {
  cat <<'EOF'
Использование: energiya abort [--prune-deps]

Останавливает и удаляет ВСЕ контейнеры, созданные из образа energiya
(по одному на папку, запущенную через energiya launch/dock). Общий глагол:
не привязан к папке.

Опции:
  --prune-deps  Также удалить тома node_modules — зависимости будут установлены
                заново при следующем запуске. Без флага установленные деревья
                сохраняются: контейнеры одноразовые, тома — нет.
  -h, --help    Эта справка.

Примеры:
  energiya abort
  energiya abort --prune-deps
EOF
}

case "${1:-}" in
-h | --help)
  usage
  exit 0
  ;;
esac

IMAGE="energiya"
PRUNE_DEPS=false
[ "${1:-}" = "--prune-deps" ] && PRUNE_DEPS=true

CONTAINERS="$(docker ps -aq --filter "ancestor=${IMAGE}" 2>/dev/null || true)"

if [ -z "${CONTAINERS}" ]; then
  echo "→ No ${IMAGE} containers found."
else
  for CONTAINER in ${CONTAINERS}; do
    NAME="$(docker inspect -f '{{.Name}}' "${CONTAINER}" | sed 's|^/||')"
    echo "→ Stopping ${NAME}..."
    docker stop "${CONTAINER}" >/dev/null
    docker rm "${CONTAINER}" >/dev/null
    echo "✓ ${NAME} stopped and removed."
  done
fi

if [ "${PRUNE_DEPS}" = true ]; then
  # A volume still attached to a container cannot be removed, hence the order.
  DEPVOLS="$(docker volume ls -q --filter "name=agent-node-modules-" 2>/dev/null || true)"
  if [ -z "${DEPVOLS}" ]; then
    echo "→ No node_modules volumes to prune."
  else
    for vol in ${DEPVOLS}; do
      docker volume rm "${vol}" >/dev/null && echo "✓ removed ${vol}"
    done
  fi
fi
