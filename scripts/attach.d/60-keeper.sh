#!/bin/bash
set -euo pipefail

# Attach check, run on each SSH attach from /opt/devcontainer/attach.d/: reads the devkit
# keeper's stamp, <run dir>/keeper, and warns on stderr when its heartbeat is missing or older
# than 180 s, when it waits for setup and setup's setup-complete stamp is still absent, when
# herdr's server is looping, and for each failing pass hook. Only warns: it never writes to
# stdout and always exits 0, so it can never block an attach.

# ----- SHARED UTILITIES LOADING -----------------------------------------------

# why: every output, the library's included, goes to stderr, so the attach's stdout stays the client's
exec 1>&2
# why: readlink -f, so a link to this file still finds the script tree
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
CHECK_LIB_DIR="$(cd -- "$(dirname -- "$SCRIPT_PATH")/../setup/lib" && pwd)" || exit 0
# shellcheck source=public/scripts/setup/lib/loader.sh
source "$CHECK_LIB_DIR/loader.sh" || exit 0

# ----- INTERNAL CONSTANTS -----------------------------------------------------

KEEPER_STALE_AFTER=180

# ----- FUNCTIONS --------------------------------------------------------------

# main: warns for each problem the keeper's stamp shows
main() {
	local stamp="${_DEVKIT_RUN_DIR}/keeper" heartbeat state key value
	heartbeat=$(sed -n 's/^heartbeat=//p' "$stamp" 2>/dev/null || true)
	if [[ ! "$heartbeat" =~ ^[0-9]+$ ]] || (($(devkit_now) - heartbeat > KEEPER_STALE_AFTER)); then
		log_warning "The devkit keeper's heartbeat in ${stamp} is missing or older than ${KEEPER_STALE_AFTER} s: herdr's server is not being kept up; restart the container: devkit stop, then devkit up, on the host."
	fi
	state=$(sed -n 's/^state=//p' "$stamp" 2>/dev/null || true)
	case "$state" in
	# why: once setup-complete exists the keeper starts the server at its next pass, within a second
	waiting-for-setup)
		[[ -e "${_DEVKIT_RUN_DIR}/setup-complete" ]] \
			|| log_warning "The devkit keeper is waiting for setup to complete before it starts herdr's server; see /tmp/setup.log. If setup failed or was interrupted, run devkit rebuild on the host."
		;;
	looping) log_warning "herdr's server keeps exiting: the devkit keeper restarts it with a backoff; see ${stamp}." ;;
	esac
	while IFS='=' read -r key value; do
		[[ "${value%% *}" == 0 ]] && continue
		log_warning "Pass hook ${key#hook.} fails (status ${value})."
	done < <(grep '^hook\.' "$stamp" 2>/dev/null || true)
}

# ----- ENTRY POINT ------------------------------------------------------------

main "$@" || true
exit 0
