# shellcheck shell=bash
[[ -n "${_DEVKIT_RUN_SH_LOADED:-}" ]] && return 0
readonly _DEVKIT_RUN_SH_LOADED=1

# The container's run-time records under /run/devkit, in the container layer: a docker stop
# keeps them and a rebuild clears them. Setup writes the session environment record (the
# allowlisted NAME=value pairs an SSH session, herdr's server and its panes all get) and, as its
# last step on success, the setup-complete stamp; the devkit keeper writes its own stamp there.

# ----- INTERNAL CONSTANTS -----------------------------------------------------

_DEVKIT_RUN_DIR="${_DEVKIT_RUN_DIR:-/run/devkit}"
_DEVKIT_PID1_ENVIRON="${_DEVKIT_PID1_ENVIRON:-/proc/1/environ}"

# why: an allowlist (the image ENV keys, the template remoteEnv keys, the picker entries' env/envOff names), so no .env secret reaches a session
declare -ga _DEVKIT_SESSION_ENV=(
	PATH PNPM_HOME COREPACK_ENABLE_DOWNLOAD_PROMPT GH_BROWSER DOCKER_CONFIG
	CLAUDE_CONFIG_DIR CODEX_HOME PI_CODING_AGENT_DIR SCRIPTS_REF SCRIPTS_REPO
	PROJECT_NAME CODING_AGENTS GIT_USER GIT_EMAIL REPO_SOURCE
	SSH_SIGNING
)

# ----- FUNCTIONS --------------------------------------------------------------

# devkit_session_env_value <name>: prints the variable's value from this process's environment, else from PID 1's
# Stdout: the value, one line; nothing when the name is set in neither
devkit_session_env_value() {
	local name="$1"
	if [[ -n "${!name+x}" ]]; then
		printf '%s\n' "${!name}"
	elif [[ -r "$_DEVKIT_PID1_ENVIRON" ]]; then
		tr '\0' '\n' <"$_DEVKIT_PID1_ENVIRON" | sed -n "s/^${name}=//p" | head -n1
	fi
}

# devkit_session_env_record: prints the session environment record, one NAME=value per allowlisted variable that is set
# Stdout: the record
# Notes: an empty value is left out, and so is one holding a newline, a double quote or a backslash,
#   which sshd's SetEnv cannot carry, so SSH sessions, herdr's server and its hooks get one set.
devkit_session_env_record() {
	local name value
	for name in "${_DEVKIT_SESSION_ENV[@]}"; do
		value=$(devkit_session_env_value "$name")
		[[ -n "$value" ]] || continue
		if [[ "$value" == *$'\n'* || "$value" == *'"'* || "$value" == *\\* ]]; then
			log_debug "Session variable ${name} holds a newline, a double quote or a backslash; left out of the session record"
			continue
		fi
		printf '%s=%s\n' "$name" "$value"
	done
}

# devkit_ensure_run_dir: creates the run dir, mode 0700, and resets a looser mode an earlier start left
# Notes: only root reads it (every session is root's), and it holds the session environment record.
devkit_ensure_run_dir() {
	# shellcheck disable=SC2174 # why: the parents exist in the image, and only the deepest dir's mode matters
	mkdir -p -m 700 -- "$_DEVKIT_RUN_DIR" && chmod 700 -- "$_DEVKIT_RUN_DIR"
}

# devkit_write_session_env: writes the session environment record to <run dir>/env, mode 0600
devkit_write_session_env() {
	devkit_ensure_run_dir
	atomic_write -m 600 "${_DEVKIT_RUN_DIR}/env" devkit_session_env_record
}

# devkit_read_session_env <array_name>: reads the session environment record into the named array, empty when there is none
devkit_read_session_env() {
	# shellcheck disable=SC2178 # pairs_ref is a nameref to the caller's array
	local -n pairs_ref="$1"
	pairs_ref=()
	[[ -r "${_DEVKIT_RUN_DIR}/env" ]] || return 0
	# shellcheck disable=SC2034 # filled for the caller through the nameref
	mapfile -t pairs_ref <"${_DEVKIT_RUN_DIR}/env"
}

# devkit_now: prints the current time in epoch seconds, from the _DEVKIT_CLOCK command when it is set
# Stdout: the epoch seconds, one line
devkit_now() {
	if [[ -n "${_DEVKIT_CLOCK:-}" ]]; then
		"$_DEVKIT_CLOCK"
	else
		printf '%s\n' "$EPOCHSECONDS"
	fi
}

export -f devkit_session_env_value devkit_session_env_record devkit_ensure_run_dir devkit_write_session_env devkit_read_session_env devkit_now
