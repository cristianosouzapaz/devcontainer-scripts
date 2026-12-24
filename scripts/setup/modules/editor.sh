# shellcheck shell=bash

# MODULE_NAME="editor"
# MODULE_DESCRIPTION="Points BROWSER and the code command at the live editor connection in every interactive shell, dropping VS Code's remote CLI from PATH"
# MODULE_ENTRY="editor_setup"
# MODULE_AFTER=""
# MODULE_SECRETS=""

# ----- OVERVIEW ---------------------------------------------------------------
#
# Links code to devcontainer-editor in place of the one a devcontainer feature
# installed, then appends the editor-env snippet to the system-wide bashrc once,
# so every interactive shell sets BROWSER to devcontainer-browser, drops every
# */bin/remote-cli entry from PATH so code resolves to that link, and defines a
# code function calling devcontainer-editor, after VS Code has set its own
# commit-bound helper and CLI. A re-run finds the link and the snippet's marker
# and writes nothing.

# ----- SHARED UTILITIES LOADING -----------------------------------------------

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../lib" && pwd)/loader.sh"

# ----- INTERNAL CONSTANTS -----------------------------------------------------

readonly _EDITOR_ENV_ASSET="${DEVCONTAINER_MODULES_DIR}/editor/assets/editor-env.sh"
readonly _EDITOR_ENV_MARKER='devcontainer-editor-env'
readonly _EDITOR_BASHRC_PATH="${EDITOR_BASHRC_PATH:-/etc/bash.bashrc}"
readonly _EDITOR_COMMAND="${DEVCONTAINER_SCRIPTS_DIR}/bin/devcontainer-editor"
readonly _EDITOR_CODE_LINK="${EDITOR_BIN_DIR:-/usr/local/bin}/code"

# ----- CORE SETUP -------------------------------------------------------------

# editor_bashrc_with_env <bashrc_path>: prints the existing bashrc followed by the editor-env snippet
# Stdout: the existing bashrc, when there is one, followed by the editor-env snippet
editor_bashrc_with_env() {
	if [[ -e "$1" ]]; then
		cat -- "$1" || return 1
	fi
	cat -- "$_EDITOR_ENV_ASSET"
}

# editor_link_code: makes code on PATH a link to devcontainer-editor, replacing whatever file holds the name
# Notes: setup runs after every feature, so no feature can copy its own code through the link.
editor_link_code() {
	local err
	err=$(ln -sfT -- "$_EDITOR_COMMAND" "$_EDITOR_CODE_LINK" 2>&1) && return 0
	log_error "${_EDITOR_CODE_LINK} could not be linked to devcontainer-editor (${err}); remove what holds that path and run the setup again"
	return 1
}

# editor_setup: module entry; links code to devcontainer-editor and appends the editor-env snippet to the system-wide bashrc unless its marker is already there
editor_setup() {
	local unchanged=' (already set up)'
	if [[ "$(readlink -- "$_EDITOR_CODE_LINK")" != "$_EDITOR_COMMAND" ]]; then
		editor_link_code || return 1
		unchanged=''
	fi
	if grep -qF "$_EDITOR_ENV_MARKER" "$_EDITOR_BASHRC_PATH" 2>/dev/null; then
		log_debug "Editor snippet already present in ${_EDITOR_BASHRC_PATH}, skipping"
	else
		atomic_write "$_EDITOR_BASHRC_PATH" editor_bashrc_with_env "$_EDITOR_BASHRC_PATH" || return 1
		log_debug "Pointed BROWSER at devcontainer-browser and code at devcontainer-editor in ${_EDITOR_BASHRC_PATH}"
		unchanged=''
	fi
	log_item_success "Links and code open in the connected editor${unchanged}"
}

export -f editor_setup editor_link_code editor_bashrc_with_env
