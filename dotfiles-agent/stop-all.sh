#!/usr/bin/env bash
set -euo pipefail

# Stop and remove every container created from the dotfiles-agent
# image (one per directory spawned via spawn-pi-agent.sh/attach.sh).
#
#   stop-all.sh [--prune-deps]
#
# Containers are disposable and node_modules lives in a per-folder named
# volume, so a plain stop keeps the installed dependency trees. Pass
# --prune-deps to throw them away too and force a clean reinstall next spawn.

IMAGE="dotfiles-agent"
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
