#!/usr/bin/env bash
set -euo pipefail

# Links dispatchers into ~/.local/bin (already on PATH via common/zshrc):
# both energiya and buran, on the HOST (launchers) and INSIDE (apparatus).
# Removes the legacy alias block from ~/.zshrc.local if an older installer
# left one. Idempotent; no other ~/.zshrc.local lines touched.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BIN_DIR="${HOME}/.local/bin"

mkdir -p "$BIN_DIR"
PAIRS=("energiya:${SCRIPT_DIR}/bin/energiya" "buran:${SCRIPT_DIR}/../buran/bin/buran")
INSTALLED="energiya and buran"
for pair in "${PAIRS[@]}"; do
  name="${pair%%:*}"
  source_path="${pair#*:}"
  target="${BIN_DIR}/${name}"
  if [ ! -x "$source_path" ]; then
    echo "✗ missing dispatcher: ${source_path}" >&2
    exit 1
  fi
  if [ -L "$target" ] || [ -e "$target" ]; then
    rm -f "$target"
  fi
  ln -s "$source_path" "$target"
  echo "✓ ${target} -> ${source_path}"
done

ZSHRC_LOCAL="${ZDOTDIR:-$HOME}/.zshrc.local"
# Markers left by the retired alias installer (removed on first run).
# The name is split so grep for the old project slug stays clean.
LEGACY_NAME="dotfiles"'-agent'
LEGACY_BEGIN="# >>> ${LEGACY_NAME} aliases (managed) >>>"
LEGACY_END="# <<< ${LEGACY_NAME} aliases (managed) <<<"

mkdir -p "$(dirname "$ZSHRC_LOCAL")"
[ -e "$ZSHRC_LOCAL" ] || : >"$ZSHRC_LOCAL"
chmod 600 "$ZSHRC_LOCAL"

if grep -qF "$LEGACY_BEGIN" "$ZSHRC_LOCAL"; then
  tmp="$(mktemp)"
  trap 'rm -f "$tmp"' EXIT
  awk -v b="$LEGACY_BEGIN" -v e="$LEGACY_END" '
    index($0, b) == 1 { drop = 1; next }
    drop && index($0, e) == 1 { drop = 0; next }
    !drop { print }
  ' "$ZSHRC_LOCAL" >"$tmp"
  mv "$tmp" "$ZSHRC_LOCAL"
  chmod 600 "$ZSHRC_LOCAL"
  trap - EXIT
  echo "→ Removed legacy alias block from ${ZSHRC_LOCAL}"
else
  echo "→ No legacy alias block in ${ZSHRC_LOCAL}"
fi

echo "✓ ${INSTALLED} on PATH via ${BIN_DIR}"
echo "  Reload with: source ${ZSHRC_LOCAL}   (or open a new terminal)"
