#!/usr/bin/env bash
# Clone third-party Omarchy plugins listed in plugins.manifest.
# Idempotent: an existing plugin directory is skipped, never overwritten.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugins_dir="$HOME/.config/omarchy/plugins"
mkdir -p "$plugins_dir"

while IFS=$'\t' read -r id url; do
  if [[ -z $id || $id == '#'* ]]; then
    continue
  fi
  if [[ -e "$plugins_dir/$id" ]]; then
    printf 'skip %s (already installed)\n' "$id"
    continue
  fi
  printf 'clone %s\n' "$id"
  git clone "$url" "$plugins_dir/$id"
done < "$here/plugins.manifest"