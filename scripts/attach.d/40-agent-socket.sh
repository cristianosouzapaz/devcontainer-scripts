#!/bin/bash
set -euo pipefail

# Attach hook, run on each attach from /opt/devcontainer/attach.d/: when the session forwards an
# SSH agent, links <run dir>/ssh-agent.sock to its socket, so a long-lived process that kept an
# older session's SSH_AUTH_SOCK (a herdr pane, git signing through devcontainer-ssh-sign) still
# reaches a live agent. A session without one leaves the link as it was. Silent, always exits 0.

# ----- SHARED UTILITIES LOADING -----------------------------------------------

# why: every output, the library's included, goes to stderr, so the attach's stdout stays the client's
exec 1>&2
# why: readlink -f, so a link to this file still finds the script tree
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
HOOK_LIB_DIR="$(cd -- "$(dirname -- "$SCRIPT_PATH")/../setup/lib" && pwd)" || exit 0
# shellcheck source=public/scripts/setup/lib/loader.sh
source "$HOOK_LIB_DIR/loader.sh" || exit 0

# ----- FUNCTIONS --------------------------------------------------------------

# main: relinks the stable agent socket path to the session's socket
main() {
	local link="${_DEVKIT_RUN_DIR}/ssh-agent.sock"
	[[ -S "${SSH_AUTH_SOCK:-}" ]] || return 0
	devkit_ensure_run_dir
	# why: a link made aside and renamed over the old one, so a reader never finds the path missing
	ln -sfn -- "$SSH_AUTH_SOCK" "${link}.$$"
	mv -fT -- "${link}.$$" "$link"
}

# ----- ENTRY POINT ------------------------------------------------------------

main "$@" || true
exit 0
