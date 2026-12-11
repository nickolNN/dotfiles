#!/usr/bin/env bash
set -euo pipefail

# ── Usage ────────────────────────────────────────────────────────
usage() {
  cat <<EOF
Usage: spawn-pi-agent.sh [-p HOST:GUEST]... [--network-host] [--room NAME] [--recreate] [FOLDER]

  FOLDER       Path to derive room name from (default: \$PWD)
  -p HOST:GUEST  Publish host:container port (bare PORT ≡ PORT:PORT). Repeatable.
  --network-host  Use host network (all container ports exposed, no -p needed).
  --room NAME  Override room name (default: folder basename).
  --recreate  Destroy and recreate the container now, even without a detected
              change. The only way a launch kills agents running inside.

  Env: AGENT_DOCKER_ARGS="…"  raw extra `docker run` arguments, applied when
       the container is created (--dns, --add-host, -e HTTP_PROXY=…,
       --cap-add/--device). Changing it recreates the container, like -p does.
       Word-split: an argument must not contain spaces.
EOF
  exit 1
}

# Launch pi agent in the dotfiles-agent container, connected to a
# default room named after the given folder.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGE="dotfiles-agent"

# ── Parse args ───────────────────────────────────────────────────
USER_PORTS=()
NETWORK_HOST=false
RECREATE=false
ROOM_OVERRIDE=""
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
  -r | --room)
    ROOM_OVERRIDE="$2"
    shift 2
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

FOLDER="$(realpath "${FOLDER:-$PWD}")"
ROOM="${ROOM_OVERRIDE:-$(basename "$FOLDER")}"
# Per-directory container name — never steals/kills another folder's container.
CONTAINER="$(bash "${SCRIPT_DIR}/container-name.sh" "${FOLDER}")"

# ── Port reconciliation (stateless — CLI is source of truth) ─────
# `-p HOST:GUEST` (bare PORT ≡ PORT:PORT). When `-p` is passed, the
# container's live mapping is compared and it is recreated to match exactly
# (safe: all durable state lives in volumes). With no `-p`, ports are
# left untouched so `agent-spawn` never clobbers an existing container.
normalize_port() {
  case "$1" in
  *:*) printf '%s\n' "$1" ;;
  *) printf '%s:%s\n' "$1" "$1" ;;
  esac
}

desired_ports() {
  local p
  for p in ${USER_PORTS[@]+"${USER_PORTS[@]}"}; do normalize_port "$p"; done | sort
}

current_ports() {
  docker inspect -f \
    '{{range $cp, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostPort}}=>{{$cp}}{{"\n"}}{{end}}{{end}}' \
    "$1" 2>/dev/null |
    sed -e 's|/tcp||g; s|/udp||g' -e 's|=>|:|' |
    sort
}

ports_match() {
  [ "$(desired_ports)" = "$(current_ports "${CONTAINER}")" ]
}

current_network() {
  docker inspect -f '{{.HostConfig.NetworkMode}}' "$1" 2>/dev/null || echo ""
}

network_match() {
  local cur="$(current_network "${CONTAINER}")"
  if [ "${NETWORK_HOST}" = true ]; then
    [ "${cur}" = "host" ]
  else
    [ "${cur}" != "host" ]
  fi
}

# ── AGENT_DOCKER_ARGS: host-specific escape hatch ────────────────
# Extra `docker run` flags can only take effect when the container is CREATED,
# so a change must recreate it — same rule as ports and network mode. Docker
# cannot be asked "which flags did you start with", therefore the value is
# hashed into a label at create time and the hash is compared on every launch.
# No flags are validated here: this is deliberately the un-shaped hole for
# options the script does not know about (corporate DNS, proxy env, a tun
# device for an in-container VPN client).
# The hash is empty when the variable is unset, which is also what `docker
# inspect` reports for a container created without the label — so existing
# containers are NOT recreated just because this feature was added.
docker_args_hash() {
  local raw
  raw="$(printf '%s' "${AGENT_DOCKER_ARGS:-}" | tr -s '[:space:]' ' ')"
  raw="${raw# }"; raw="${raw% }"
  [ -z "$raw" ] && return 0
  if command -v shasum >/dev/null 2>&1; then
    printf '%s' "$raw" | shasum -a 256 | cut -d' ' -f1
  else
    printf '%s' "$raw" | sha256sum | cut -d' ' -f1
  fi
}

current_docker_args_hash() {
  docker inspect -f '{{ index .Config.Labels "agent.docker-args-hash" }}' \
    "$1" 2>/dev/null | tr -d '[:space:]' || true
}

docker_args_match() {
  [ "$(current_docker_args_hash "${CONTAINER}")" = "$(docker_args_hash)" ]
}

# node_modules is a durable named volume (see create_container). Which mount a
# container got is fixed at create time, but `docker inspect` does not list
# `--tmpfs` mounts in .Mounts at all — a check that reads the mount back can
# only ever answer "no" and then destroys the container on every launch. So the
# scripts stamp a label, and a container that already has the volume counts as
# durable by its mount type too (older containers, no label yet).
node_modules_durable() {
  local mnt label
  mnt="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/home/agent/workspace/node_modules"}}{{.Type}}{{end}}{{end}}' "$1" 2>/dev/null)"
  label="$(docker inspect -f '{{ index .Config.Labels "agent.node-modules" }}' "$1" 2>/dev/null | tr -d '[:space:]')"
  [ "${mnt}" = "volume" ] || [ "${label}" = "volume" ]
}

# A running container holds live agent sessions doing real work, so no launch
# may destroy one implicitly. Reconciling ports/network/args needs a recreate;
# that is allowed only when nothing runs inside, or with --recreate.
require_recreate_ok() {
  local reason="$1"
  [ "${RECREATE}" = true ] && return 0
  if [ "$(docker inspect -f '{{.State.Running}}' "${CONTAINER}" 2>/dev/null)" = "true" ]; then
    echo "ERROR: ${reason}, but that means recreating ${CONTAINER} — and it is" >&2
    echo "       RUNNING, so every agent inside would be killed." >&2
    echo "       Accept it: re-run with --recreate. Or leave it as is." >&2
    exit 1
  fi
  return 0
}

# ── node_modules staleness guard ─────────────────────────────────
# A persisted-but-stale tree is worse than an empty one: installs look
# successful while running old code. npm does not record the source lock's
# hash in node_modules/.package-lock.json, so keep our own marker on the
# volume and combine it with an mtime check:
#   marker + lock newer than the installed tree  -> stale, warn loudly
#   empty volume / no marker                     -> warn (unless fresh install)
node_modules_guard() {
  docker exec "${CONTAINER}" bash -c '
    nm=/home/agent/workspace/node_modules
    lock=/home/agent/workspace/package-lock.json
    [ -f "$lock" ] || exit 0
    [ -d "$nm" ] || exit 0
    h_new=$(sha256sum "$lock" | cut -d" " -f1)
    marker="$nm/.dotfiles-agent-lock-hash"
    h_old=$(cat "$marker" 2>/dev/null || true)
    if [ ! -f "$nm/.package-lock.json" ]; then
      if [ -n "$(ls -A "$nm" 2>/dev/null)" ]; then
        echo "⚠ node_modules has content but no .package-lock.json — run: npm ci"
      else
        echo "⚠ node_modules volume is EMPTY — run: npm ci"
      fi
    elif [ -n "$h_old" ] && [ "$h_new" != "$h_old" ] && \
         [ "$lock" -nt "$nm/.package-lock.json" ]; then
      echo "⚠ package-lock.json changed since node_modules was installed — run: npm ci"
    fi
    echo "$h_new" > "$marker" 2>/dev/null || true
  ' || true
}

# ── Build image if needed ────────────────────────────────────────
if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
  echo "→ Building ${IMAGE} image..."
  bash "${SCRIPT_DIR}/build.sh"
fi

# ── Ensure container exists ──────────────────────────────────────
create_container() {
  echo "→ Creating container ${CONTAINER} for ${FOLDER}..."
  local PORT_ARGS=()
  local p
  for p in ${USER_PORTS[@]+"${USER_PORTS[@]}"}; do
    PORT_ARGS+=("-p" "$(normalize_port "$p")")
  done
  [ ${#USER_PORTS[@]} -gt 0 ] && echo "→ Ports: ${USER_PORTS[*]}"

  local MOUNTS=(-v "${FOLDER}:/home/agent/workspace")

  # Shadow the host's node_modules with a PERSISTENT named volume keyed by the
  # container name. The host copy must stay hidden: it may hold macOS-built
  # native modules (node-gyp) that break on Linux, and virtiofs IO is ~10-22x
  # slower than the VM's ext4 for small files. volume-nocopy is essential —
  # without it Docker seeds the volume from the virtiofs content, i.e. copies
  # the macOS tree into Linux. Durable on purpose: a recreate to change ports
  # must not cost a full reinstall (node_modules_guard warns about staleness).
  # A fresh nocopy volume comes up root-owned, so chown it after create.
  MOUNTS+=(--mount "type=volume,source=agent-node-modules-${CONTAINER},target=/home/agent/workspace/node_modules,volume-nocopy=true")

  # Build output stays on tmpfs (throwaway by design). AGENT_SHADOW_DIRS:
  # space-separated workspace-relative names; the mount is agent-owned, else
  # installs hit EACCES.
  for dir in ${AGENT_SHADOW_DIRS:-}; do
    [ -n "$dir" ] || continue
    MOUNTS+=(--tmpfs "/home/agent/workspace/${dir}:exec,uid=$(id -u),gid=$(id -g),mode=755")
  done

  # Only bind host git/ssh config when it actually exists. A missing source
  # makes Docker auto-create a DIRECTORY, which then can't be mounted over
  # the container's existing file (~/.gitconfig is baked in by the build's
  # `git config --global protocol.version 2`) -> OCI "not a directory".
  [ -f "${HOME}/.gitconfig" ] && MOUNTS+=(-v "${HOME}/.gitconfig:/home/agent/.gitconfig:ro")
  [ -d "${HOME}/.ssh" ] && MOUNTS+=(-v "${HOME}/.ssh:/home/agent/.ssh:ro")
  # Sessions and long-term memory are both one shared volume per name, so
  # every room's agent sees the same history and the same brain. The image
  # pre-creates both dirs so a fresh volume is seeded agent-owned.
  MOUNTS+=(-v "agent-sessions:/home/agent/.pi/agent/sessions")
  MOUNTS+=(-v "agent-memory:/home/agent/.pi/agent/memory")
  MOUNTS+=(-v "agent-rooms:/home/agent/.pi/agent/rooms")

  local NET_ARGS=()
  if [ "${NETWORK_HOST}" = true ]; then
    NET_ARGS+=(--network host)
  fi

  # Word-split on purpose: `-e HTTP_PROXY=http://host.docker.internal:3128`
  # becomes two argv entries, which is exactly how docker wants it.
  local EXTRA_ARGS=()
  for a in ${AGENT_DOCKER_ARGS:-}; do EXTRA_ARGS+=("$a"); done
  # Record what was applied so the next launch can tell unchanged from
  # "the host changed its mind". An empty value is fine and means "nothing".
  NET_ARGS+=(--label "agent.docker-args-hash=$(docker_args_hash)")
  NET_ARGS+=(--label "agent.node-modules=volume")

  docker run -d --name "${CONTAINER}" \
    --init \
    ${PORT_ARGS[@]+"${PORT_ARGS[@]}"} \
    ${NET_ARGS[@]+"${NET_ARGS[@]}"} \
    ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} \
    "${MOUNTS[@]}" \
    --entrypoint sleep \
    "${IMAGE}" \
    infinity

  # Fix root-owned fresh volume (see note above); stat-first so the
  # common case costs one exec and no recursive chown.
  docker exec -u root "${CONTAINER}" bash -c \
    "[ \"\$(stat -c %u /home/agent/workspace/node_modules)\" = \"$(id -u)\" ] || chown -R $(id -u):$(id -g) /home/agent/workspace/node_modules"
}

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
    echo "  drops the installed deps. Migrate with: spawn --recreate"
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
SKILLS_DIR="${SCRIPT_DIR}/../agent-skills"
if [ -d "${SKILLS_DIR}" ]; then
  docker exec "${CONTAINER}" mkdir -p /home/agent/.agents/skills
  docker cp "${SKILLS_DIR}/." "${CONTAINER}:/home/agent/.agents/skills/"
fi

# Same reason for the container-wide rules file: baked at build time, but an
# edit in the repo must reach a reused container without a rebuild.
CONTAINER_AGENTS="${SCRIPT_DIR}/../CONTAINER_AGENTS.md"
if [ -f "${CONTAINER_AGENTS}" ]; then
  docker cp "${CONTAINER_AGENTS}" "${CONTAINER}:/home/agent/AGENTS.md"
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
"${SCRIPT_DIR}/check-remote-skills.sh" "${CONTAINER}" || true

# ── Record tmux session for desktop-notification "Attach" ────────
# Hop-back target for the persistent "Pi needs you" alert. Runs only
# inside tmux; silently a no-op otherwise (no tmux, or launched from a
# bare shell). The host bridge reads ~/.pi-notify/<room>.attach.
record_tmux_session() {
  if [ -n "${TMUX:-}" ] && command -v tmux >/dev/null 2>&1; then
    local session
    session="$(tmux display-message -p '#{session_name}' 2>/dev/null || true)"
    if [ -n "$session" ]; then
      mkdir -p "$HOME/.pi-notify"
      printf '%s\n' "$session" >"$HOME/.pi-notify/${ROOM}.attach"
    fi
  fi
}
record_tmux_session

# ── Ensure rooms volume is writable (uid may drift across image rebuilds) ──
docker run --rm -u root -v agent-rooms:/dest "${IMAGE}" \
  chown -R agent:dialout /dest/ 2>/dev/null || true

# ── Set default room + launch pi ─────────────────────────────────
# Extensions are installed/updated at build time (Dockerfile). Don't re-run
# `pi update --extensions` here: it was a full network npm install on every
# launch. Skip the startup pi.dev version check too.
echo "→ Launching pi agent in room «${ROOM}»..."
exec docker exec -it -w /home/agent/workspace -e "PI_AGENT_ROOM=${ROOM}" "${CONTAINER}" \
  bash -c "
    mkdir -p ~/.pi/agent/rooms/${ROOM} && \
    if [ -f ~/.pi/agent/rooms/config.json ]; then \
      jq --arg room \"${ROOM}\" '.defaultRoom = \$room' \
        ~/.pi/agent/rooms/config.json > /tmp/rc.json && \
      mv /tmp/rc.json ~/.pi/agent/rooms/config.json; \
    else \
      echo '{\"defaultRoom\":\"${ROOM}\"}' > ~/.pi/agent/rooms/config.json; \
    fi && \
    export PI_SKIP_VERSION_CHECK=1; exec pi"
