#!/usr/bin/env bash
# Generic fzf panel engine. Sourced, never executed directly.
#
# Contract (frozen — both energiya and buran panels code against this):
#   panel_run TITLE HEADER_CMD ACTIONS
#     TITLE      : short panel name shown in the banner
#     HEADER_CMD : bash string, evaluated every loop; prints live status lines
#     ACTIONS    : newline-separated "label<TAB>command" pairs; command is a
#                  bash string run via eval. The command "__quit__" (or an
#                  empty / Esc selection) leaves the panel.
#
# Each loop: redraw banner + fresh status, offer the action labels through
# fzf, run the chosen command, pause for Enter, repeat. Requires fzf and a
# tty; without fzf it degrades to a hint and returns non-zero.

panel_run() {
  local title="$1" header_cmd="$2" actions="$3"

  if ! command -v fzf >/dev/null 2>&1; then
    printf '%s\n' "$title" \
      "fzf не найден — панель недоступна. Используй глаголы (см. -h)." >&2
    return 1
  fi

  local labels choice cmd header
  labels="$(printf '%s\n' "$actions" | awk -F'\t' 'NF >= 2 { print $1 }')"
  [ -n "$labels" ] || return 0

  while :; do
    header="$(eval "$header_cmd" 2>&1)"
    clear 2>/dev/null || printf '\n\n'
    printf '══ %s ══\n%s\n\n' "$title" "$header"

    choice="$(printf '%s\n' "$labels" \
      | fzf --height=40% --reverse --border --prompt='действие > ')" || return 0
    [ -z "$choice" ] && return 0

    cmd="$(printf '%s\n' "$actions" \
      | awk -F'\t' -v c="$choice" '$1 == c { sub(/^[^\t]*\t/, ""); print; exit }')"
    case "$cmd" in "" | __quit__) return 0 ;; esac

    printf '\n→ %s\n' "$choice"
    eval "$cmd"
    printf '\n'
    read -r -p '↵ назад в панель… ' _ </dev/tty || return 0
  done
}
