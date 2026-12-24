# shellcheck shell=bash

# CORE_NAME="persistent-data"
# CORE_DESCRIPTION="Initializes persistent-data storage and managed tool paths"
# CORE_ENTRY="persistent_data_setup"
# CORE_AFTER=""
# CORE_SECRETS=""

# ----- OVERVIEW ---------------------------------------------------------------
#
# Runs before every module that touches persistent storage: initializes the
# persistent-data storage layout and the managed home-directory links, so later
# modules write straight into the persistent volumes.

# ----- SHARED UTILITIES LOADING -----------------------------------------------

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../lib" && pwd)/loader.sh"

# ----- HELPER FUNCTIONS -------------------------------------------------------

# persistent_data_create_category_directories: creates the directory of every registered category
persistent_data_create_category_directories() {
	local ids category_id category_path
	local -a category_ids=()

	# why: captured, not read from < <(...), whose failure status is never seen
	ids=$(inventory_ids all) || return 1
	[[ -n "$ids" ]] || return 0
	mapfile -t category_ids <<<"$ids"
	for category_id in "${category_ids[@]}"; do
		category_path="$(persistent_data_category_path "$category_id")"
		mkdir -p "$category_path" || return 1
	done
}

# persistent_data_initialize: writes or checks the schema marker of each scope, then creates the category directories, each step under its locks
persistent_data_initialize() {
	with_shared_data_lock persistent_data_schema_initialize shared || return 1
	with_project_data_lock persistent_data_schema_initialize project || return 1
	with_shared_data_lock with_project_data_lock persistent_data_create_category_directories
}

# persistent_data_link_all: ensures each category's managed link in document order, an agent's before the session stores linked inside its directory
persistent_data_link_all() {
	local ids category_id
	local -a category_ids=()

	ids=$(inventory_ids all) || return 1
	[[ -n "$ids" ]] || return 0
	mapfile -t category_ids <<<"$ids"
	for category_id in "${category_ids[@]}"; do
		persistent_data_link_ensure "$category_id" || return 1
	done
}

# ----- CORE SETUP -------------------------------------------------------------

# persistent_data_setup: core entry; initializes storage, then ensures every managed link under the shared lock
# Notes: a session store's link is written inside the shared volume, which every
#   project on the host mounts, so the links are made under the shared lock.
persistent_data_setup() {
	persistent_data_initialize
	with_shared_data_lock persistent_data_link_all
	log_item_success "Agent and tool data linked to the persistent volumes"
}

export -f persistent_data_create_category_directories \
	persistent_data_initialize persistent_data_link_all persistent_data_setup
