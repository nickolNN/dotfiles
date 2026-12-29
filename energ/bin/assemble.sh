#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

usage() {
  cat <<'EOF'
Использование: energiya assemble [--no-cache|-n]

Собирает образ energiya для архитектуры хоста (amd64/arm64). Общий глагол:
не привязан к папке.

Опции:
  --no-cache, -n  Сборка без кэша слоёв.
  -h, --help      Эта справка.

Env: AGENT_PUBLIC_REGISTRY=1 — принудительно публичный npmjs, игнорируя ~/.npmrc.
     GOPROXY — прокси Go, передаётся в сборку (по умолчанию proxy.golang.org).

Примеры:
  energiya assemble
  energiya assemble --no-cache
EOF
}

case "${1:-}" in
-h | --help)
  usage
  exit 0
  ;;
esac

NO_CACHE=""
if [[ "${1:-}" == "--no-cache" || "${1:-}" == "-n" ]]; then
  NO_CACHE="--no-cache"
fi

ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')

# ── Preflight: gitignored host files the image depends on ────────
# These hold secrets and are intentionally not committed. A build without
# models.json produces an unusable agent, and mcp.json is rewritten by the
# image build — fail fast rather than halfway through a long build.
missing=0
for f in common/pi/models.json common/pi/mcp.json; do
  if [[ ! -f "$f" ]]; then
    printf 'ERROR: %s is missing (gitignored, host-specific).\n' "$f"
    missing=1
  fi
done
if [[ "$missing" -ne 0 ]]; then
  printf 'Create the missing file(s) on the host, then rebuild.\n'
  exit 1
fi

# ── Preflight: extra CA drop folder ───────────────────────────────
# The image build COPYs energ/certs/, so the folder has to exist — but
# being EMPTY is a legitimate state on a machine with no corporate CA (its
# contents are gitignored; only .gitkeep is tracked). mkdir keeps `COPY` from
# failing on a fresh clone, and the count below is informational, never fatal.
mkdir -p energ/certs
ca_count=0
ca_key=""
while IFS= read -r f; do
  if grep -qs -e "-----BEGIN .*PRIVATE KEY-----" "$f"; then ca_key="$f"; continue; fi
  ca_count=$((ca_count + 1))
  printf 'CA: will trust %s\n' "$f"
done < <(find energ/certs -maxdepth 1 -type f \( -name '*.pem' -o -name '*.crt' \) | sort)

# A private key here is skipped by the Dockerfile loop, but it means the folder
# is used wrongly and a secret is sitting in a build context — stop and say so.
if [ -n "$ca_key" ]; then
  printf 'ERROR: %s contains a PRIVATE KEY.\n' "$ca_key" >&2
  printf '       Only certificates belong in energ/certs/.\n' >&2
  exit 1
fi
if [ "$ca_count" -eq 0 ]; then
  printf 'CA: none in energ/certs/ — using the standard Debian store.\n'
fi

# ── Optional corporate npm registry (from host ~/.npmrc) ─────────
# The Dockerfile mounts this as a BuildKit secret (.npmrc) during npm
# installs; it is never baked into a layer. If the host npmrc points at a
# registry that is unreachable right now (e.g. Artifactory with VPN off),
# fall back to public npmjs by mounting an empty npmrc (/dev/null).
# AGENT_PUBLIC_REGISTRY=1 forces the public registry regardless.
NPMRC_SRC=/dev/null
if [[ "${AGENT_PUBLIC_REGISTRY:-0}" != "1" && -f "$HOME/.npmrc" ]]; then
  registry=$(sed -nE 's#^registry=(https?://[^/]+).*#\1#p' "$HOME/.npmrc" | head -1)
  if [[ -z "$registry" ]]; then
    NPMRC_SRC="$HOME/.npmrc"   # no custom registry line: auth-only, harmless
  elif curl -sk -m 6 -o /dev/null "$registry"; then
    NPMRC_SRC="$HOME/.npmrc"
    printf 'npm: using host registry %s\n' "$registry"
  else
    printf 'npm: host registry %s unreachable — falling back to npmjs\n' "$registry"
  fi
fi

docker build \
  ${NO_CACHE} \
  --platform "linux/${ARCH}" \
  --build-arg "AGENT_UID=$(id -u)" \
  --build-arg "AGENT_GID=$(id -g)" \
  --build-arg "GOPROXY=${GOPROXY:-https://proxy.golang.org,direct}" \
  --secret "id=npmrc,src=${NPMRC_SRC}" \
  -t energiya \
  -f energ/Dockerfile \
  .
