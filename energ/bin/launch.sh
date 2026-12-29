#!/usr/bin/env bash
set -euo pipefail

# ── Usage ────────────────────────────────────────────────────────
usage() {
  cat <<EOF
Использование: energiya launch [-p HOST:GUEST]... [--network-host] [--recreate] [--no-pi] [FOLDER]

Запускает pi-агента в контейнере папки (по умолчанию \$PWD).

Опции:
  FOLDER          Папка; её basename — метка уведомлений (по умолчанию: \$PWD).
  -p HOST:GUEST   Опубликовать порт хост:контейнер (голый PORT ≡ PORT:PORT).
                  Можно повторять.
  --network-host  Сеть хоста: все порты контейнера доступны, -p не нужен.
  --recreate      Уничтожить и пересоздать контейнер сейчас, даже без обнаруженных
                  изменений. Единственный случай, когда launch убивает агентов внутри.
  --no-pi         Поднять контейнер и оверлей, но НЕ заходить внутрь — вернуть управление.
  --buran         Войти в пульт полёта бурана ВНУТРИ контейнера (вместо pi).
                  Поднимает энергию для корня репозитория dotfiles и показывает панель.
                  Сам буран на хосте не исполняется — только внутри энергии.
  -h, --help      Эта справка.

Env: AGENT_DOCKER_ARGS="…" — сырые дополнительные аргументы \`docker run\`,
     применяются при создании контейнера (--dns, --add-host, -e HTTP_PROXY=…,
     --cap-add/--device). Изменение пересоздаёт контейнер, как и -p.
     Разбивается по словам: аргумент не должен содержать пробелов.

Примеры:
  energiya launch                     # pi в контейнере текущей папки
  energiya launch --buran             # пульт бурана внутри энергии
  energiya launch -p 3000:3000 ~/code/app
EOF
  exit "${1:-1}"
}

# Launch pi agent in the energiya container for the given folder.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGE="energiya"
# shellcheck source=./lib.sh
source "${SCRIPT_DIR}/lib.sh"

# ── Parse args ───────────────────────────────────────────────────
USER_PORTS=()
NETWORK_HOST=false
RECREATE=false
NO_PI=false
ENTER_BURAN=false
FOLDER=""
while [ $# -gt 0 ]; do
  case "$1" in
  -p | --port)
    USER_PORTS+=("$2")
    shift 2
    ;;
  --network-host)
    NETWORK_HOST=true
    shift
    ;;
  --recreate)
    RECREATE=true
    shift
    ;;
  --no-pi)
    NO_PI=true
    shift
    ;;
  --buran)
    ENTER_BURAN=true
    shift
    ;;
  -h | --help)
    usage 0
    ;;
  -*)
    usage
    ;;
  *)
    FOLDER="$1"
    shift
    ;;
  esac
done

# ── Guards ───────────────────────────────────────────────────────
if [ "${NETWORK_HOST}" = true ] && [ ${#USER_PORTS[@]} -gt 0 ]; then
  echo "ERROR: --network-host and -p are incompatible. With host networking," >&2
  echo "       all container ports are already on the host — drop -p." >&2
  exit 1
fi

# --buran targets the dotfiles repo root, where the buran apparatus lives.
if [ "${ENTER_BURAN}" = true ] && [ -z "${FOLDER}" ]; then
  FOLDER="${SCRIPT_DIR}/../.."
fi

FOLDER="$(abspath_dir "${FOLDER:-$PWD}")"
LABEL="$(basename "$FOLDER")"
# Per-directory container name — never steals/kills another folder's container.
CONTAINER="$(bash "${SCRIPT_DIR}/callsign.sh" "${FOLDER}")"

# ── Build image if needed ────────────────────────────────────────
if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
  echo "→ Building ${IMAGE} image..."
  bash "${SCRIPT_DIR}/assemble.sh"
fi

# ── Ensure container exists ──────────────────────────────────────
STATE="$(docker inspect -f '{{.State.Status}}' "${CONTAINER}" 2>/dev/null || true)"

if [ -z "${STATE}" ]; then
  create_container
elif [ "${RECREATE}" = true ]; then
  echo "→ --recreate — destroying ${CONTAINER} (agents inside are killed)..."
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  create_container
elif [ ${#USER_PORTS[@]} -gt 0 ] && ! ports_match; then
  require_recreate_ok "Port map changed (${USER_PORTS[*]})"
  echo "→ Port map changed (${USER_PORTS[*]}) — recreating ${CONTAINER}..."
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  create_container
elif ! network_match; then
  cur_net="$(current_network "${CONTAINER}")"
  want_net=$([ "${NETWORK_HOST}" = true ] && echo host || echo bridge)
  require_recreate_ok "Network mode differs (${cur_net} → ${want_net})"
  echo "→ Network mode changed (${cur_net} → ${want_net}) — recreating ${CONTAINER}..."
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  create_container
elif ! docker_args_match; then
  require_recreate_ok "AGENT_DOCKER_ARGS changed (${AGENT_DOCKER_ARGS:-<unset>})"
  echo "→ AGENT_DOCKER_ARGS changed (${AGENT_DOCKER_ARGS:-<unset>}) — recreating ${CONTAINER}..."
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  create_container
elif ! node_modules_durable "${CONTAINER}"; then
  # Migrate a tmpfs container to the durable volume. Nothing is lost either
  # way (the tree is disposable today), so a running container is only
  # warned about rather than destroyed.
  if [ "${STATE}" = "running" ]; then
    echo "⚠ ${CONTAINER} still has node_modules on a tmpfs: a future recreate"
    echo "  drops the installed deps. Migrate with: energiya launch --recreate"
  else
    echo "→ Migrating ${CONTAINER} onto the durable node_modules volume..."
    docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
    create_container
  fi
elif [ "${STATE}" != "running" ]; then
  echo "→ Starting container ${CONTAINER}..."
  # A `docker start` failure means the container was created with a stale
  # mount (e.g. an old unconditional ~/.gitconfig bind). Recreate it rather
  # than loop on the same error — its only durable state is in the image +
  # the workspace/sessions/memory volumes, so this is safe and self-healing.
  if ! docker start "${CONTAINER}" >/dev/null; then
    echo "→ Start failed (stale mount?) — recreating ${CONTAINER}..."
    docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
    create_container
  fi
fi

node_modules_guard

# ── Sync local skills into the container ─────────────────────────
# Skills ship baked into the image, but a skill added/edited in the repo
# after the image was built would never reach a container — the image is
# only rebuilt on demand and the container is reused across launches.
# Overlay the repo's agent-skills/ every launch (idempotent, cheap) so
# local skills stay current; remote skills baked into the image are left
# untouched because docker cp only merges the local subdirectories over
# the top.
SKILLS_DIR="${SCRIPT_DIR}/../../agent-skills"
if [ -d "${SKILLS_DIR}" ]; then
  docker exec "${CONTAINER}" mkdir -p /home/agent/.agents/skills
  docker cp "${SKILLS_DIR}/." "${CONTAINER}:/home/agent/.agents/skills/"
fi

# Same reason for the container-wide rules file: baked at build time, but an
# edit in the repo must reach a reused container without a rebuild.
CONTAINER_AGENTS="${SCRIPT_DIR}/../../CONTAINER_AGENTS.md"
if [ -f "${CONTAINER_AGENTS}" ]; then
  docker cp "${CONTAINER_AGENTS}" "${CONTAINER}:/home/agent/AGENTS.md"
fi

# The shared global rules file is baked the same way (the repo symlink dangles
# inside the image, so the build materializes a copy); refresh it too, or a repo
# edit to GLOBAL_AGENTS.md stays invisible until a rebuild.
GLOBAL_AGENTS="${SCRIPT_DIR}/../../GLOBAL_AGENTS.md"
if [ -f "${GLOBAL_AGENTS}" ]; then
  docker cp "${GLOBAL_AGENTS}" "${CONTAINER}:/home/agent/.pi/agent/AGENTS.md"
fi

# The image snapshots pi/extensions/subagent as COPIES, so a repo edit to the
# extension stays invisible until a rebuild: the step agent runs stale code
# while the prompts already name children only the new code knows. Link the
# mounted repo version when it is present, keep the baked copy otherwise.
docker exec "${CONTAINER}" bash -c '
  src=/home/agent/workspace/pi/extensions/subagent
  dst=/home/agent/.pi/agent/extensions/subagent
  if [ -f "$src/index.ts" ] && [ -f "$src/agents.ts" ]; then
    mkdir -p "$dst"
    ln -sf "$src/index.ts" "$dst/index.ts"
    ln -sf "$src/agents.ts" "$dst/agents.ts"
  fi
' >/dev/null 2>&1 || true

# Remote skills are baked at build time and the repo overlay cannot add them,
# so a skill that entered the Dockerfile list after the last image build is
# missing here in silence. Make it a warning (never a failure) — pipeline step
# prompts inject those files and an empty injection is invisible otherwise.
"${SCRIPT_DIR}/preflight.sh" "${CONTAINER}" || true

# ── Record tmux session for desktop-notification "Attach" ────────
# Hop-back target for the persistent "Pi needs you" alert. Runs only
# inside tmux; silently a no-op otherwise (no tmux, or launched from a
# bare shell). The host bridge reads ~/.pi-notify/<label>.attach.
record_tmux_session() {
  if [ -n "${TMUX:-}" ] && command -v tmux >/dev/null 2>&1; then
    local session
    session="$(tmux display-message -p '#{session_name}' 2>/dev/null || true)"
    if [ -n "$session" ]; then
      mkdir -p "$HOME/.pi-notify"
      printf '%s\n' "$session" >"$HOME/.pi-notify/${LABEL}.attach"
    fi
  fi
}
record_tmux_session

# ── Launch pi ────────────────────────────────────────────────────
# Extensions are installed/updated at build time (Dockerfile). Don't re-run
# `pi update --extensions` here: it was a full network npm install on every
# launch. Skip the startup pi.dev version check too.
# -e repeats the create-time label so containers created before it existed
# still post the folder basename without a recreate.
if [ "${NO_PI}" = true ]; then
  echo "→ контейнер ${CONTAINER} готов (--no-pi: pi не запускается)."
  exit 0
fi

if [ "${ENTER_BURAN}" = true ]; then
  echo "→ вход в пульт бурана (label «${LABEL}»)..."
  exec docker exec -it -w /home/agent/workspace/buran "${CONTAINER}" \
    bash /home/agent/workspace/buran/bin/buran
fi

echo "→ Launching pi agent (label «${LABEL}»)..."
exec docker exec -it -e PI_NOTIFY_LABEL="${LABEL}" -w /home/agent/workspace "${CONTAINER}" \
  bash -c 'export PI_SKIP_VERSION_CHECK=1; exec pi'
