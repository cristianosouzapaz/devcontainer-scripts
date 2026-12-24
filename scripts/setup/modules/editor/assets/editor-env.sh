# shellcheck shell=bash
# devcontainer-editor-env: points BROWSER at devcontainer-browser and the code command at
# devcontainer-editor. VS Code sets BROWSER and puts its commit-bound remote CLI first on PATH when
# it starts a terminal; this runs after that. It drops every */bin/remote-cli entry from PATH, so
# any process the shell starts, Bash or not, finds the editor unit's code link to devcontainer-editor,
# and defines a code function, exported to every Bash process, as a second net. Both survive a
# VS Code reconnect or update. Processes that never start from an interactive shell (VS Code
# tasks, extension-spawned processes) keep VS Code's CLI. EDITOR, VISUAL and GIT_EDITOR stay
# unset on purpose: a git commit or rebase run by an agent would otherwise wait on the editor
# forever. The common-utils feature's lines, above these in the bashrc, set GIT_EDITOR to a code
# that waits, so it is cleared here.
# The first word is the marker editor_setup greps for: keep it verbatim.
export BROWSER=/usr/local/bin/devcontainer-browser

# _devcontainer_editor_path: removes every */bin/remote-cli entry from PATH, keeping every other entry, empty ones included, in order
# Notes: pure Bash, so it costs no process at every shell start; idempotent and set -u safe.
_devcontainer_editor_path() {
	local rest="${PATH-}:" entry kept=''
	[[ -n "${PATH+set}" ]] || return 0
	while [[ -n "$rest" ]]; do
		entry="${rest%%:*}"
		rest="${rest#*:}"
		case "$entry" in
			*/bin/remote-cli|*/bin/remote-cli/) ;;
			*) kept+=":$entry" ;;
		esac
	done
	PATH="${kept#:}"
}
_devcontainer_editor_path
unset -f _devcontainer_editor_path

# _devcontainer_editor_git: unsets a GIT_EDITOR that common-utils' bashrc lines set, never one the shell was started with, which is the user's
_devcontainer_editor_git() {
	local entry
	[[ "${GIT_EDITOR-}" == 'code --wait' || "${GIT_EDITOR-}" == 'code-insiders --wait' ]] || return 0
	while IFS= read -r -d '' entry; do
		[[ "$entry" != GIT_EDITOR=* ]] || return 0
	done < "/proc/$$/environ"
	unset GIT_EDITOR
}
_devcontainer_editor_git
unset -f _devcontainer_editor_git

# code <arg...>: opens files in the live editor connection's current window, through devcontainer-editor's allowlist
code() {
	/usr/local/bin/devcontainer-editor "$@"
}
export -f code
