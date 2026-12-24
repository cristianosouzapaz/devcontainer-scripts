# shellcheck shell=bash
[[ -n "${_ATOMIC_WRITE_SH_LOADED:-}" ]] && return 0
readonly _ATOMIC_WRITE_SH_LOADED=1

# Whole-file writes that a reader sees either as they were or as they end up,
# never half-written. Setup trusts a file's presence or content on the next run
# (an existing config is kept, a schema marker is compared), so a file truncated
# by a failed or interrupted write would otherwise be taken as done forever.

# ----- FUNCTIONS --------------------------------------------------------------

# atomic_write [-m <mode>] <target> <command...>: replaces <target> with the command's stdout in one rename
# Returns: the command's status, or 1 for a refused target, a temp-file, metadata or
#   rename failure; the target is then untouched and no temp file is left behind.
# Notes: the temp file is created next to the target, resolved through a symlink so
#   the link survives: the targets live on persistent-data volumes, where a mv from
#   /tmp would be a copy, not a rename. An existing target keeps its owner and group,
#   and its mode unless -m gives one; a new one gets -m's mode, else 0644, never the
#   umask's, since an engine may start a container under umask 0000. Anything but a
#   regular file (a device, a FIFO, a directory) is refused, never replaced. The
#   command runs in a condition, so its own status decides, not errexit inside it.
atomic_write() {
	local mode='' target tmp_file rc=0

	if [[ "$1" == -m ]]; then
		mode="$2"
		shift 2
	fi
	target=$(readlink -m -- "$1") || return 1
	shift
	if [[ -e "$target" && ! -f "$target" ]]; then
		log_error "Not a regular file, refusing to replace it: $target"
		return 1
	fi
	tmp_file=$(mktemp "${target}.XXXXXX") || return 1
	"$@" >"$tmp_file" || rc=$?
	if [[ "$rc" -eq 0 && -e "$target" ]]; then
		chown --reference="$target" -- "$tmp_file" || rc=1
		if [[ "$rc" -eq 0 ]]; then
			chmod --reference="$target" -- "$tmp_file" || rc=1
		fi
	fi
	if [[ "$rc" -eq 0 && ( -n "$mode" || ! -e "$target" ) ]]; then
		chmod "${mode:-644}" -- "$tmp_file" || rc=1
	fi
	if [[ "$rc" -eq 0 ]]; then
		mv -f -- "$tmp_file" "$target" || rc=1
	fi
	if [[ "$rc" -ne 0 ]]; then
		rm -f -- "$tmp_file"
		return "$rc"
	fi
}

export -f atomic_write
