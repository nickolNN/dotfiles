#!/usr/bin/env bash
# Shared reconcile / container-create helpers for launch.sh and dock.sh.
# Sourced after IMAGE is set; callers provide USER_PORTS, NETWORK_HOST,
# RECREATE, CONTAINER, FOLDER and LABEL. Also brings in the portable
# helpers (abspath_dir/hash256/hash8) for every caller.
# shellcheck source=./portable.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/portable.sh"

# ── Port reconciliation (stateless — CLI is source of truth) ─────
# `-p HOST:GUEST` (bare PORT ≡ PORT:PORT). When `-p` is passed, the
# container's live mapping is compared and it is recreated to match exactly
# (safe: all durable state lives in volumes). With no `-p`, ports are
# left untouched so launch/dock never clobber an existing container.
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
  printf '%s' "$raw" | hash256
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
  # The lock is the bind-mounted host file, so hash it here with the
  # portable helper; only the marker write needs the container volume.
  local h_new=""
  if [ -f "${FOLDER}/package-lock.json" ]; then
    h_new="$(hash256 "${FOLDER}/package-lock.json")"
  fi
  docker exec "${CONTAINER}" bash -c '
    nm=/home/agent/workspace/node_modules
    lock=/home/agent/workspace/package-lock.json
    [ -f "$lock" ] || exit 0
    [ -d "$nm" ] || exit 0
    h_new="'"${h_new}"'"
    marker="$nm/.energiya-lock-hash"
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
  # Sessions and long-term memory are one shared volume each: every container
  # shares the sessions/memory volumes. The image pre-creates both dirs so a
  # fresh volume is seeded agent-owned.
  MOUNTS+=(-v "agent-sessions:/home/agent/.pi/agent/sessions")
  MOUNTS+=(-v "agent-memory:/home/agent/.pi/agent/memory")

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

  # The notification label is fixed for this container's folder: it is the
  # key of the ~/.pi-notify/<label>.attach file record_tmux_session writes,
  # so the bridge can match posted notifications back to this tmux session.
  docker run -d --name "${CONTAINER}" \
    --init \
    -e PI_NOTIFY_LABEL="${LABEL}" \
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
