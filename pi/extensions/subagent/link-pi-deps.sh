#!/usr/bin/env bash
set -euo pipefail

# The extension is loaded by the globally installed pi, so its bare imports
# resolve only inside that process. Editors and vitest resolve from this
# directory instead; link the same packages here so both see one copy.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_ROOT="$(cd "$HERE/../.." && pwd)"
GLOBAL_ROOT="${PI_GLOBAL_NODE_MODULES:-/opt/bun/install/global/node_modules}"

if [ ! -d "$GLOBAL_ROOT/typebox" ]; then
  echo "global pi install not found at $GLOBAL_ROOT" >&2
  echo "set PI_GLOBAL_NODE_MODULES to its node_modules directory" >&2
  exit 1
fi

for root in "$PI_ROOT" "$HERE"; do
  mkdir -p "$root/node_modules/@earendil-works"
  for pkg in pi-coding-agent pi-agent-core pi-ai pi-tui; do
    target="$root/node_modules/@earendil-works/$pkg"
    [ -e "$target" ] || ln -s "$GLOBAL_ROOT/@earendil-works/$pkg" "$target"
  done
  target="$root/node_modules/typebox"
  [ -e "$target" ] || ln -s "$GLOBAL_ROOT/typebox" "$target"
  echo "linked pi packages into $root/node_modules"
done