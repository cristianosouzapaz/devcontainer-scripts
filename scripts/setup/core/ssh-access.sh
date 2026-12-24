# shellcheck shell=bash

# CORE_NAME="ssh-access"
# CORE_DESCRIPTION="Configures key-only SSH access through a per-session sshd -i and the attach hook"
# CORE_ENTRY="ssh_access_setup"
# CORE_AFTER="persistent-data"
# CORE_SECRETS="SSH_AUTHORIZED_KEYS"

# ----- OVERVIEW ---------------------------------------------------------------
#
# No sshd listens: each SSH connection runs `sshd -i` through `docker exec`, so this unit
# only writes what such a session reads. It writes the sshd drop-in config (key-only,
# TCP forwarding on, the host key kept in the shared volume so a rebuild keeps it, and
# SetEnv for the session environment record it writes first: the allowlisted environment an
# sshd session would otherwise not get, which herdr's server also reads), a profile.d script
# giving a login shell the same PATH (Debian's /etc/profile resets it for root), root's
# authorized_keys from SSH_AUTHORIZED_KEYS (empty without it, so nobody can log in), and
# /etc/ssh/sshrc, the attach hook every SSH session runs. It also appends to the system bashrc,
# once, a snippet that runs the live-copy attach check in an interactive shell with no SSH pty, so
# a VS Code terminal, a herdr pane and an SSH editor's terminal warn on a copy that is not live.

# ----- SHARED UTILITIES LOADING -----------------------------------------------

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../lib" && pwd)/loader.sh"

# ----- CONFIGURATION VARIABLES ------------------------------------------------

# Documented in README.md#configuration-variables:
# - SSH_AUTHORIZED_KEYS: public keys allowed to log in, separated by ;

# ----- INTERNAL CONSTANTS -----------------------------------------------------

_SSH_CONFIG_DIR="${_SSH_CONFIG_DIR:-/etc/ssh}"
_SSH_ROOT_HOME="${_SSH_ROOT_HOME:-/root}"
_SSH_RUN_DIR="${_SSH_RUN_DIR:-/run/sshd}"
_SSH_PROFILE_DIR="${_SSH_PROFILE_DIR:-/etc/profile.d}"
_SSH_ATTACH_DIR="${_SSH_ATTACH_DIR:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)/attach.d}"
_SSH_BASHRC_PATH="${_SSH_BASHRC_PATH:-/etc/bash.bashrc}"
# why: the snippet's first word, which ssh_access_install_banner greps for, so a re-run never appends it twice
_SSH_BASHRC_MARKER='devcontainer-live-copy-warning'
_SSH_ATTACH_BIN="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)/bin/devcontainer-attach"

# ----- HELPER FUNCTIONS -------------------------------------------------------

# build_sshd_config <host_key>: prints the sshd drop-in config, its SetEnv line from setup's session environment record
# Stdout: the sshd_config.d file
# Notes: the record holds only values sshd can quote (devkit_session_env_record).
build_sshd_config() {
	local host_key="$1" pair
	local -a pairs=() record=()
	printf '%s\n' \
		'# Written by the ssh-access setup unit on every run; edits are replaced.' \
		"HostKey ${host_key}" \
		'PermitRootLogin prohibit-password' \
		'PubkeyAuthentication yes' \
		'PasswordAuthentication no' \
		'KbdInteractiveAuthentication no' \
		'AuthorizedKeysFile .ssh/authorized_keys' \
		'UseDNS no' \
		'GSSAPIAuthentication no' \
		'AllowTcpForwarding yes' \
		'AllowAgentForwarding yes'
	devkit_read_session_env record
	for pair in "${record[@]}"; do
		pairs+=("\"${pair}\"")
	done
	# why: sshd applies only its first SetEnv line (servconf.c), so every pair must share one line
	[[ ${#pairs[@]} -eq 0 ]] || printf 'SetEnv %s\n' "${pairs[*]}"
}

# build_authorized_keys: prints SSH_AUTHORIZED_KEYS one key per line, blanks dropped
# Stdout: the authorized_keys file
build_authorized_keys() {
	local key
	local -a keys=()
	IFS=';' read -r -a keys <<<"${SSH_AUTHORIZED_KEYS:-}"
	for key in "${keys[@]}"; do
		key="${key#"${key%%[![:space:]]*}"}"
		key="${key%"${key##*[![:space:]]}"}"
		[[ -z "$key" ]] || printf '%s\n' "$key"
	done
}

# build_profile_path: prints the profile.d script re-exporting the session PATH for a login shell
# Stdout: the profile.d script; only its comment when PATH is unset or holds a single quote
build_profile_path() {
	local path_value
	path_value=$(sed -n 's/^PATH=//p' "${_DEVKIT_RUN_DIR}/env" 2>/dev/null || true)
	printf '%s\n' '# Written by the ssh-access setup unit: the SSH session PATH, which /etc/profile resets.'
	[[ -n "$path_value" && "$path_value" != *"'"* ]] || return 0
	printf "export PATH='%s'\n" "$path_value"
}

# build_sshrc: prints /etc/ssh/sshrc, which hands the attach hooks to the kit's attach runner
# Stdout: the sshrc script
# Notes: sshd runs it with /bin/sh before every session. devcontainer-attach runs each hook in
#   name order with stdin closed and stdout sent to stderr, ignoring its failure, so no hook can
#   corrupt or block an attach; VS Code's postAttachCommand runs the same runner.
build_sshrc() {
	printf '%s\n' \
		'# Written by the ssh-access setup unit: the attach hook of every SSH session.' \
		"exec '${_SSH_ATTACH_BIN}' '${_SSH_ATTACH_DIR}'"
}

# build_bashrc_with_banner: prints the system bashrc followed by the live-copy snippet
# Stdout: the system bashrc, then an empty line and the snippet
# Notes: an SSH login with a pty already ran the check through sshrc, and a non-interactive shell
#   must stay silent, so the snippet runs it only in an interactive shell with no SSH_TTY: an SSH
#   editor's terminals (VS Code Remote-SSH, Zed) have no pty, so they still get the warning.
build_bashrc_with_banner() {
	if [[ -e "$_SSH_BASHRC_PATH" ]]; then
		cat -- "$_SSH_BASHRC_PATH" || return 1
	fi
	cat <<EOF

# ${_SSH_BASHRC_MARKER}: written once by the ssh-access setup unit; warns when this copy is not live.
if [[ \$- == *i* && -z "\${SSH_TTY:-}" ]]; then
	"${_SSH_ATTACH_DIR}/50-live-copy.sh" </dev/null >&2 || :
fi
EOF
}

# ssh_access_install_banner: appends the live-copy snippet to the system bashrc, once
ssh_access_install_banner() {
	if grep -qF "$_SSH_BASHRC_MARKER" "$_SSH_BASHRC_PATH" 2>/dev/null; then
		log_debug "Live-copy warning already present in ${_SSH_BASHRC_PATH}, skipping"
		return 0
	fi
	atomic_write "$_SSH_BASHRC_PATH" build_bashrc_with_banner || return 1
	log_debug "Installed the live-copy warning in ${_SSH_BASHRC_PATH}"
}

# ensure_host_key <path>: creates the ed25519 host key once, never replacing one, and rewrites its .pub from it when the two differ
# Notes: generated aside and linked into place, since link(2) fails on an existing
#   target, so two projects' setups sharing the volume keep one key. Only the private
#   key is linked: the .pub derived from it always matches, whichever setup won.
ensure_host_key() {
	local key="$1" tmp public_key
	if [[ ! -f "$key" ]]; then
		mkdir -p -- "$(dirname -- "$key")"
		chmod 700 -- "$(dirname -- "$key")"
		tmp="${key}.$$"
		rm -f -- "$tmp" "${tmp}.pub"
		ssh-keygen -q -t ed25519 -N '' -C devkit -f "$tmp" || return 1
		ln -- "$tmp" "$key" 2>/dev/null || true
		rm -f -- "$tmp" "${tmp}.pub"
		log_debug "SSH host key generated at ${key}"
	fi
	public_key="$(ssh-keygen -y -f "$key")" || return 1
	if ! cmp -s <(printf '%s\n' "$public_key") "${key}.pub"; then
		atomic_write "${key}.pub" printf '%s\n' "$public_key" || return 1
	fi
	chmod 644 -- "${key}.pub"
	chmod 600 -- "$key"
}

# ----- CORE SETUP -------------------------------------------------------------

# ssh_access_setup: core entry; writes the sshd drop-in config, authorized_keys and the attach hook
ssh_access_setup() {
	local host_key count

	check_command ssh-keygen || {
		log_error "ssh-keygen not found; the image lacks openssh-server"
		return 1
	}

	host_key="$(persistent_data_root shared)/ssh/ssh_host_ed25519_key"
	ensure_host_key "$host_key"
	devkit_write_session_env

	# shellcheck disable=SC2174 # why: the parents exist in the image, and only the deepest dir's mode matters
	mkdir -p -m 755 -- "${_SSH_CONFIG_DIR}/sshd_config.d" "$_SSH_RUN_DIR" "$_SSH_PROFILE_DIR"
	# shellcheck disable=SC2174 # why: the parents exist in the image, and only the deepest dir's mode matters
	mkdir -p -m 700 -- "${_SSH_ROOT_HOME}/.ssh"
	# why: fixed modes, also on a dir an earlier run left writable: docker:dind starts containers under umask 0000, and sshd refuses a writable run dir or ~/.ssh
	chmod 755 -- "${_SSH_CONFIG_DIR}/sshd_config.d" "$_SSH_RUN_DIR" "$_SSH_PROFILE_DIR"
	chmod 700 -- "${_SSH_ROOT_HOME}/.ssh"
	# why: 0600, since the SetEnv lines are the container's environment
	atomic_write -m 600 "${_SSH_CONFIG_DIR}/sshd_config.d/devkit.conf" build_sshd_config "$host_key"
	atomic_write -m 644 "${_SSH_PROFILE_DIR}/devkit-path.sh" build_profile_path
	atomic_write -m 644 "${_SSH_CONFIG_DIR}/sshrc" build_sshrc
	ssh_access_install_banner
	atomic_write -m 600 "${_SSH_ROOT_HOME}/.ssh/authorized_keys" build_authorized_keys

	count=$(grep -c . "${_SSH_ROOT_HOME}/.ssh/authorized_keys" || true)
	if [[ "$count" -eq 0 ]]; then
		log_item_warning "SSH_AUTHORIZED_KEYS is not set: SSH login stays disabled"
		return 0
	fi
	log_item_success "SSH access ready (${count} authorized key(s))"
}

export -f build_sshd_config build_profile_path build_authorized_keys build_sshrc build_bashrc_with_banner ssh_access_install_banner ensure_host_key ssh_access_setup
