#!/bin/bash
set -euo pipefail

# Attach check, run on each SSH attach from /opt/devcontainer/attach.d/: warns on stderr when this
# container's project volume is not the live copy, as the live-copy marker
# <project root>/.devkit/live.json reads it, or when an agent's session store is not linked into
# the project volume. Only warns: it never writes to stdout, never changes anything, and always
# exits 0, so it can never block an attach. The marker's reader is the library's
# live_copy_marker_state, which the devkit keeper's live gate reads too. The system bashrc runs
# it in an interactive shell with no SSH_TTY, so a VS Code terminal and a herdr pane warn too.

# ----- SHARED UTILITIES LOADING -----------------------------------------------

# why: every output, the library's included, goes to stderr, so the attach's stdout stays the client's
exec 1>&2
# why: readlink -f, so a link to this file still finds the script tree
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
CHECK_LIB_DIR="$(cd -- "$(dirname -- "$SCRIPT_PATH")/../setup/lib" && pwd)" || exit 0
# shellcheck source=public/scripts/setup/lib/loader.sh
source "$CHECK_LIB_DIR/loader.sh" || exit 0

# ----- FUNCTIONS --------------------------------------------------------------

# live_copy_check_marker: warns when the marker reads not live, naming its state and devkit-switch status
live_copy_check_marker() {
	local state

	state=$(live_copy_marker_state)
	[[ "$state" == 'live' ]] && return 0
	log_warning "This copy is not live: its live-copy marker reads ${state}. Work here is not the live project; run devkit-switch status on the PC to see which machine is live."
}

# live_copy_check_stores: warns for each session store whose managed link state is not ok
live_copy_check_stores() {
	local category_id state

	while IFS= read -r category_id; do
		[[ -n "$category_id" ]] || continue
		state=$(persistent_data_link_state "$category_id" 2>/dev/null) || state='unreadable'
		[[ "$state" == 'ok' ]] && continue
		log_warning "Session store ${category_id} is not linked into the project volume (link state: ${state}); run devcontainer-data status."
	done < <(inventory_read -r '.categories[] | select(.relativePath | startswith(".agent-sessions/")) | .id' 2>/dev/null)
}

# main: runs both checks, each failure-proof
main() {
	live_copy_check_marker || true
	live_copy_check_stores || true
	return 0
}

main "$@" || true
exit 0
