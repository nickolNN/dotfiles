#!/usr/bin/env zsh
# Pure-zsh host-panel selector — the host TUI. Host dependencies are docker +
# zsh only; fzf lives inside the container (energ/bin/panel.sh keeps panel_run).
# This is the UI half of the host panel: it renders the menu and reads keys,
# then prints the chosen key to stdout. Bash (host-panel.sh panel_loop) owns
# orchestration and dispatches the returned key — the frozen MENU_KEYS /
# MENU_LABELS / dispatch contract is unchanged.
#
# Usage: zsh-menu.zsh TITLE HEADER ACTIONS
#   TITLE   : banner name
#   HEADER  : live status text (re-evaluated by bash each loop, passed in)
#   ACTIONS : newline-separated "key<TAB>label" pairs
# stdout carries ONLY the chosen key (empty on quit); all rendering goes to
# stderr so command substitution in bash captures the choice cleanly.
#
# Keys: up/down navigate · Enter selects · a menu key (1-5/i/b/q) selects
# instantly while the filter is empty · typing builds a case-insensitive
# substring filter on the label · Backspace edits · Esc clears the filter or
# quits · q quits. No fzf, no gum — zsh builtins only.

emulate -L zsh
setopt extended_glob

local title=${1:-панель} header=${2:-} actions=${3:-}
local -a keys labels
local k l
while IFS=$'\t' read -r k l; do
	[[ -n $k ]] || continue
	keys+=("$k")
	labels+=("$l")
done <<<"$actions"
(( ${#keys} )) || exit 0

local query='' sel=1 choice='' REPLY=''
local -a idx
local C=$'\e[36m' B=$'\e[1m' R=$'\e[0m' REV=$'\e[7m' DIM=$'\e[2m'

refilter() {
	idx=()
	local i
	for (( i = 1; i <= ${#keys}; i++ )); do
		if [[ -z $query || ${labels[i]:l} == *"${query:l}"* ]]; then
			idx+=("$i")
		fi
	done
	(( ${#idx} && sel > ${#idx} )) && sel=${#idx}
	(( sel < 1 )) && sel=1
}

draw() {
	printf '\e[2J\e[H' >&2
	printf '%s══ %s ══%s\n' "$B$C" "$title" "$R" >&2
	[[ -n $header ]] && printf '%s\n' "$header" >&2
	printf '\n' >&2
	[[ -n $query ]] && printf '%sфильтр:%s %s\n' "$DIM" "$R" "$query" >&2
	local n i
	if (( ${#idx} == 0 )); then
		printf '  %sнет совпадений%s\n' "$DIM" "$R" >&2
	else
		for (( n = 1; n <= ${#idx}; n++ )); do
			i=$idx[n]
			if (( n == sel )); then
				printf '%s ❯ %s) %s %s\n' "$REV$C" "${keys[i]}" "${labels[i]}" "$R" >&2
			else
				printf '   %s%s%s) %s\n' "$C" "${keys[i]}" "$R" "${labels[i]}" >&2
			fi
		done
	fi
	printf '\n%s↑/↓ · Enter · номер/буква · тип=фильтр · Esc · q%s\n' "$DIM" "$R" >&2
}

readkey() {
	local c rest
	IFS= read -r -k1 c
	if [[ $c == $'\e' ]]; then
		rest=''
		IFS= read -r -k2 -t 0.05 rest 2>/dev/null
		case $rest in
		'[A' | 'OA') REPLY=up ;;
		'[B' | 'OB') REPLY=down ;;
		'[C' | 'OC') REPLY=right ;;
		'[D' | 'OD') REPLY=left ;;
		*) REPLY=esc ;;
		esac
	elif [[ $c == $'\n' || $c == $'\r' || -z $c ]]; then
		REPLY=enter
	elif [[ $c == $'\x7f' || $c == $'\b' ]]; then
		REPLY=backspace
	else
		REPLY=$c
	fi
}

local saved=''
if [[ -t 0 ]]; then
	saved="$(stty -g 2>/dev/null)"
	stty -icanon -echo min 1 time 0 2>/dev/null
	printf '\e[?25l' >&2
fi
trap '[[ -n $saved ]] && stty "$saved" 2>/dev/null; printf "\e[?25h\e[0m" >&2' EXIT

refilter
while true; do
	draw
	readkey
	case $REPLY in
	up)
		(( ${#idx} )) && (( sel = (sel - 2 + ${#idx}) % ${#idx} + 1 ))
		;;
	down)
		(( ${#idx} )) && (( sel = sel % ${#idx} + 1 ))
		;;
	enter)
		if (( ${#idx} )); then
			choice=${keys[idx[sel]]}
			break
		fi
		;;
	esc)
		if [[ -n $query ]]; then
			query=''
			refilter
		else
			break
		fi
		;;
	backspace)
		query=${query[1,-2]}
		refilter
		;;
	q | Q) break ;;
	*)
		if [[ -z $query ]]; then
			local m found=0
			for (( m = 1; m <= ${#keys}; m++ )); do
				if [[ ${keys[m]} == "$REPLY" ]]; then
					choice=${keys[m]}
					found=1
					break
				fi
			done
			(( found )) && break
		fi
		if [[ ${#REPLY} == 1 && $REPLY == [[:print:]] ]]; then
			query+=$REPLY
			refilter
		fi
		;;
	esac
done

printf '%s' "$choice"