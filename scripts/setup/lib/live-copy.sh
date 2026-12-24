# shellcheck shell=bash
[[ -n "${_LIVE_COPY_SH_LOADED:-}" ]] && return 0
readonly _LIVE_COPY_SH_LOADED=1

# The reader of the live-copy marker, <project root>/.devkit/live.json, which devkit-switch writes.
# A marker reads live when its state is `live` or there is no marker; any other state, and a
# marker that cannot be read, reads not live. The attach check warns on it and the devkit keeper
# starts herdr's server only on a copy it reads live.

# ----- FUNCTIONS --------------------------------------------------------------

# live_copy_marker_state: prints the marker's state word: live, a not-live state, or unreadable
# Stdout: the state word, one line
# Notes: only a directory that can be listed proves the marker absent, so a parent that
#   cannot be searched or is not a directory reads unreadable, never as no marker; and
#   only a plain word is a state, so jq's raw output, which a command substitution trims,
#   never turns a state such as "live\n" into live.
live_copy_marker_state() {
	local root marker devkit state

	root=$(persistent_data_root project)
	devkit="${root}/.devkit"
	marker="${devkit}/live.json"
	if [[ ! -e "$marker" && ! -L "$marker" ]]; then
		if [[ -d "$devkit" && -r "$devkit" && -x "$devkit" ]] \
			|| [[ ! -e "$devkit" && ! -L "$devkit" && -d "$root" && -r "$root" && -x "$root" ]]; then
			printf '%s\n' 'live'
		else
			printf '%s\n' 'unreadable'
		fi
		return 0
	fi
	if ! command -v jq >/dev/null 2>&1; then
		printf '%s\n' 'unreadable'
		return 0
	fi
	state=$(jq -er 'if (.state | type) == "string" and (.state | length > 0 and (test("[^A-Za-z0-9-]") | not)) then .state else error("no state") end' "$marker" 2>/dev/null) \
		|| state='unreadable'
	# why: jq reads an empty file as no input and succeeds with no output
	[[ -n "$state" ]] || state='unreadable'
	printf '%s\n' "$state"
}
