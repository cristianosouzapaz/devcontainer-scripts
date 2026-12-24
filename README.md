# DevContainer Scripts

A template for bootstrapping isolated, reproducible development environments using VS Code Dev Containers.

[![License](https://img.shields.io/github/license/cristianosouzapaz/devcontainer-scripts)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/cristianosouzapaz/devcontainer-scripts)](https://github.com/cristianosouzapaz/devcontainer-scripts/commits/main)
[![VS Code Dev Containers](https://img.shields.io/badge/VS%20Code-Dev%20Containers-007ACC)](https://code.visualstudio.com/docs/devcontainers/containers)
![Windows · PowerShell 5.1+](https://img.shields.io/badge/Windows-PowerShell%205.1%2B-5391FE)
![Docker](https://img.shields.io/badge/-Docker-2496ED)

## Overview

The kit is **an isolated agentic development environment (ADE)**: several coding agents can work, in parallel if needed, each in its own worktree when useful, inside a container that protects the host. Working on one branch at a time in the main VS Code window stays a valid use.

This starter kit creates a **Fully Isolated DevContainer** using Docker Volumes. It keeps your source code and development environment completely contained within Docker, ensuring no file system pollution on your local machine while providing a clean, disposable, and reproducible workspace.

## Requirements

- **Windows** with **PowerShell 5.1+**, to run the launcher and the project picker
- **Docker**, local or on a remote host reached through a Docker context (see [Pinning a Docker Context](#pinning-a-docker-context))
- **An SSH client** to attach — Windows' built-in OpenSSH, or any editor or tool that connects over SSH

## Quick Start

### 1. Initialize a New Project

Download the launcher — the only file you keep locally, no clone needed — and run it; the
execution-policy bypass applies to that one process only and changes no machine setting:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/stable/launcher.ps1 -OutFile launcher.ps1 -UseBasicParsing
powershell -ExecutionPolicy Bypass -File .\launcher.ps1
```

Each run downloads the latest released `project-init.ps1` and all template files from this repository's `stable` release channel into a temp folder and executes them automatically, so the saved launcher never needs refreshing. A launcher that downloads from `main` does not follow releases; download it again to follow `stable`.

The script prompts for project type, optional features, secrets file location, an optional Docker context name, destination path, project name, repository URL(s) and any extra workspace folders.

The optional features are the entries of `devcontainer.entries.json`. An entry may declare `env`, environment variables written to `remoteEnv` of the generated `devcontainer.json` when it is selected, and `envOff`, those written when it is not — for example, the SSH commit signing entry sets `SSH_SIGNING` to `true` or `false`.

The **Docker** entry is off by default. It mounts the host's Docker socket into the container, and a process that can reach that socket can start a privileged container and become root on the host — so selecting it gives the coding agents root access to the Docker host and gives up the container's isolation. Turn it on only when the project needs Docker inside the container, such as `docker compose` or image builds. Without it, VS Code still creates the container through your Docker host or context as usual.

### 2. Configure Secrets

Create `%USERPROFILE%\.config\.env` on your machine to store credentials that the container needs at startup. This file is mounted read-only inside the container at `/root/.config/devcontainer/.env`, out of reach of the dependency install, and never committed to source control. Projects generated before 4.3.0 mount it at `/tmp/.env`: regenerate `devcontainer.json` with the script, or setup skips the dependency install and names the file.

If Docker runs on another machine, the file has to live on that machine instead — Docker resolves a mount source on the daemon's filesystem, not on yours. The script asks where it is during initialization and defaults to the local path above; set `DEVCONTAINER_SECRETS_PATH` on your Windows machine to have your usual remote location offered as a second option, one keypress away. It is never selected for you — a one-off setup step to redo if you rebuild that machine.

All other settings can be adjusted in `devcontainer.json` after the project is initialized.

### 3. Launch

The launcher ends by offering to start the project: `[1]` brings it up and opens VS Code attached to it (this needs the `code` command on `PATH`), `[2]` brings it up headless and names its `ssh` command, `[3]` starts nothing. Pass `-Start vscode|headless|none` to answer without the prompt; a run whose input is redirected and gets no `-Start` starts nothing. VS Code attaches to the running container rather than reopening the folder in one, so the editor never recreates it. A non-default Docker context is named in the link the launcher opens; attaching by hand from VS Code uses its own active context.

To start it later, or from another machine, save the host commands' entry once, next to the launcher; like it, it is never refreshed:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/stable/devkit.ps1 -OutFile devkit.ps1 -UseBasicParsing
```

Then bring the project up and attach:

```powershell
powershell -ExecutionPolicy Bypass -File .\devkit.ps1 up --project my-app
ssh my-app
```

Each command acts on the active Docker context, or the one given with `--context <name>`. `up` creates the container, starts a stopped one, and refuses with "run rebuild" once the `.devcontainer` folder changed; `rebuild` recreates it and keeps the volumes; `status` and `stop` do what they say. While the container is created, `up` and `rebuild` print the setup's output as it runs; a failure is one `refused:` line that says what to do next, with exit code 2. Every successful `up` or `rebuild` also writes the project's SSH entry (`ssh-entry` writes it alone) and, when VS Code's Dev Containers extension has its storage folder on this PC, a named configuration for the container that VS Code owns no part of: attaching opens `/workspace/<project>` and runs the kit's attach hooks. Logging in needs your public key in `SSH_AUTHORIZED_KEYS` (see [Secret Variables](#secret-variables)). VS Code's *Reopen in Container* and *Rebuild Container* are not supported: `devkit.ps1` creates the container, with settings VS Code does not pass, such as the path of your `.env` file. Use `devkit.ps1 up` or `devkit.ps1 rebuild`, then attach VS Code.

Any client that speaks SSH attaches through that entry, an editor or an agentic development environment included. A client that runs a remote helper inside the container installs it under the container user's home, so a rebuild removes it and the client installs it again at its next attach; the kit keeps no per-client cache. A remote helper uses about 500 MB of memory per attached container, which matters on a small host. Remote helpers on arm64, whose native terminal modules differ, are not verified.

Without an editor attached, a link a command wants to open (such as `gh auth login --web`) is printed for you to open in your browser, and a repository host with no token in `.env` is warned about in the setup's output, since `git push` would fail; set its token in `.env` as `GIT_CLONE_TOKEN_<HOST>`, or `GIT_CLONE_TOKEN` for every host without one (see [Git access](#git-access)), or run `gh auth login && gh auth setup-git` in the container.

On first launch, the setup script runs in three phases, each opened by a `── <phase> ──` header:

- **Core** — what the kit always sets up, never a choice: persistent data, Git (cloning the repositories and installing their dependencies), the VS Code workspace file, the coding agents and Herdr.
- **Modules** — the optional features: each one selected during initialization is activated, and each one that was not reports `skipped: not selected`; a selected module whose inputs aren't configured warns `skipped: <reason>`, such as `skipped: NGROK_AUTHTOKEN not set`, and says what to set.
- **Summary** — the names of the data volumes, every optional module as on or off with its reason, the sign-in state of each agent and tool, and, when there is anything to do, an *Action needed* list of every warning of the run and each missing sign-in with its login command.

### Pinning a Docker Context

If your machine drives more than one Docker daemon (for instance a local Docker Desktop and a remote host), the script also asks for an optional Docker context name. Answering it writes `containers.environment.DOCKER_CONTEXT` into a `settings.json` under a `.vscode` folder in the generated project, so opening that folder always builds against the intended daemon instead of whatever context happens to be active. Leaving the prompt blank writes nothing; no `.vscode` folder is created.

The key is read by the [Container Tools extension](https://marketplace.visualstudio.com/items?itemName=ms-azuretools.vscode-containers) (`ms-azuretools.vscode-containers`); see its documentation for how it is applied and what happens without it installed.

Set `DEVCONTAINER_DOCKER_CONTEXT` on your Windows machine to have your usual context offered as an answer instead of retyping it for every project — a one-off setup step to redo if you rebuild that machine.

This pairs with the remote-daemon secrets path in step 2: the secrets path tells the project where credentials live on a remote daemon's filesystem, and the Docker context tells VS Code which daemon to use in the first place. The `devkit.ps1` commands do not read that setting: they take the context with `--context`, or use the active one.

## Configuration

Environment variables control the setup behavior. Set non-secret variables in `devcontainer.json` and secrets in your local `.config/.env` file.

The generated `devcontainer.json` also sets `"shutdownAction": "none"`: the container keeps running after a client disconnects, until you stop it with `devkit.ps1 stop --project <project-name>` or `docker stop <project-name>`. To reattach to its Herdr session, connect with `ssh <project-name>` and run `herdr`, or run `docker exec -it <project-name> herdr` on the Docker host.

The container's main process is the devkit keeper, one per container (a second one, such as `devkit-keeper` run by hand, exits at once): within a second of setup completing, it starts Herdr's server on the live copy (on a copy whose live-copy marker does not read live it starts none, and `herdr` fails at once saying so), and it restarts it whenever it exits, so the agent panes resume with no client attached. `herdr` never starts the server itself: with none up, it waits up to 30 s for the keeper's, then fails naming it, and it refuses a named session (`--session`, `session attach`), since the keeper serves only the default one. No restart policy is set, so a container stopped for any reason — `devkit stop`, a Docker daemon restart, a host reboot or a power loss — stays stopped until you run `devkit.ps1 up`; if the keeper itself dies, the container stops too.

The keeper writes its state to `/run/devkit/keeper` every second while it waits for setup (`waiting-for-setup`) or the copy is not live (`not-live`), then every 60 s. On a copy that is not live, each SSH attach and each interactive bash shell with no SSH pty (a VS Code terminal, a herdr pane, an SSH editor's terminal) warns on stderr to run `devkit-switch status` on the PC. Each SSH attach also warns on stderr when that heartbeat is older than 180 s, when the keeper still waits for setup (if setup failed or was interrupted, run `devkit rebuild` on the host), when Herdr keeps exiting (3 exits with no 10 min of uptime between them; restarts back off from 1 s, doubling to 60 s) or when a pass hook fails. A pass hook is any executable you put in `/opt/devcontainer/keeper.d/`: while the server is up, each pass runs them in name order, with no arguments, the SSH session's environment (including `HOME`, `USER`, `LOGNAME` and `SHELL`) plus `PERSISTENT_DATA_PROJECT_ROOT`, and at most 60 s each before its process group is killed.

### Secret Variables

These sensitive variables should be set in your local `.config/.env` file only.

#### Git access

| Variable                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Default |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------ |
| `GIT_CLONE_TOKEN`        | Global fallback PAT for authenticating git clone/fetch (GitHub, GitLab, Gitea, Bitbucket, or any HTTP(S) git host). Used for any host without a more specific `GIT_CLONE_TOKEN_<HOST>` (see below).                                                                                                                                                                                                                                                                                   | -       |
| `GIT_CLONE_TOKEN_<HOST>` | Per-host PAT override, for setups where `REPO_SOURCE_N` spans multiple git hosts each needing a different token. Falls back to `GIT_CLONE_TOKEN` when unset — see [Multi-repo](#multi-repo) for the naming rule.                                                                                                                                                                                                                                          | -       |
| `GIT_SIGNING_KEY`        | SSH public key for commit signing (e.g. `ssh-ed25519 AAAA...`). Required for SSH commit signing.                                                                                                                                                                                                                                                                                                                                                                                      | -       |

#### SSH access

| Variable              | Description                                                                                                                       | Default |
| :-------------------- | :-------------------------------------------------------------------------------------------------------------------------------- | :------ |
| `SSH_AUTHORIZED_KEYS` | Public keys allowed to log in over SSH, separated by `;` (e.g. `ssh-ed25519 AAAA... me@pc`). Without it, nobody can log in over SSH. | -       |

#### Modules

| Variable          | Description                        | Default |
| :---------------- | :--------------------------------- | :------ |
| `NGROK_AUTHTOKEN` | Token to configure ngrok tunneling | -       |

#### Conventions

| Variable                 | Description | Default |
| :----------------------- | :---------- | :------ |
| `PERSIST_<NAME>`         | Variables prefixed with `PERSIST_` are written to `/etc/environment` with the prefix stripped — `PERSIST_FOO` becomes `FOO` for all container processes.                                                                                                                                                                                                                                                                                                                                                                                          | -       |
| `INSTALL_ENV_<NAME>`     | Variables prefixed with `INSTALL_ENV_` reach the dependency install with the prefix stripped — `INSTALL_ENV_FOO` becomes `FOO`. The install otherwise gets only `PATH`, the locale, `TERM`, `COREPACK_ENABLE_DOWNLOAD_PROMPT`, `GIT_TERMINAL_PROMPT`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, the HTTP(S) proxies and `NODE_EXTRA_CA_CERTS`. | -       |

### Configuration Variables

Defaults come from setup; add a variable to `remoteEnv` in `devcontainer.json` only to change
it, then rebuild. Each default below is the one setup applies (`scripts/setup/lib/loader.sh`).

#### Git identity

| Variable    | Description                                                                                                                          | Default |
| :---------- | :----------------------------------------------------------------------------------------------------------------------------------- | :------ |
| `GIT_USER`  | Git user name for commits and credentials (required). Filled by `project-init.ps1`, which offers the host's `git config --global user.name`.  | -       |
| `GIT_EMAIL` | Git email for commits (required). Filled by `project-init.ps1`, which offers the host's `git config --global user.email` and validates it. | -       |

#### Credentials

| Variable            | Description                                     | Default |
| :------------------ | :---------------------------------------------- | :------ |
| `CLEAN_CREDENTIALS` | Remove git credentials after setup (true/false) | `false` |

#### Dependency install

| Variable                     | Description | Default |
| :--------------------------- | :---------- | :------ |
| `GIT_TOKEN_DURING_INSTALL`   | Let dependency installation use the git clone token (true/false). The install always runs as the unprivileged `dep-install` account and does not run, with the reason logged, if that account could reach a setup secret (a failed install, fatal under `REQUIRE_DEPENDENCY_INSTALL`). `true` hands it a copy of the clone token, for dependencies that are private git repositories fetched with it; every lifecycle script of the project and of its dependencies can then read the token. | `false` |
| `REQUIRE_DEPENDENCY_INSTALL` | Fail container setup if the project's dependencies can't be installed (true/false). When `false`, a failed install is only a warning. | `false` |

#### Logging

Setup writes each run to `/tmp/setup.log`, keeping the previous run as `setup.log.1`; the *Sync Global Agent Assets* task writes its own `/tmp/agent-assets.log` the same way. When setup fails, the recorded error stack is always printed before the closing line.

| Variable          | Description | Default |
| :---------------- | :---------- | :------ |
| `LOG_LEVEL`       | Minimum log level: `DEBUG`, `INFO`, `SUCCESS`, `WARNING`, `ERROR`, `FATAL`. `DEBUG` (or `devcontainer-setup.sh --debug`) also adds UTC timestamps to the top-level step lines. | `INFO` |
| `STRUCTURED_LOGS` | Output logs in JSON format (true/false); every record carries its setup phase (`core`, `modules`, `summary`, empty before the first) in a `phase` field instead of a header, and the setup unit that wrote it in a `module` field (empty outside a unit) | `false` |
| `NO_COLOR`        | Honored as a standard: any non-empty value disables color in the log output; the status symbols (`⚙ → ✔ ⚠ ✖`) are kept. Log-file output is never colored regardless. | - |

#### Release channel

| Variable      | Description | Default |
| :------------ | :---------- | :------ |
| `SCRIPTS_REF` | Build arg, not `remoteEnv`: the git ref the image fetches the setup scripts from, persisted in the image as an env var. It also picks the ref the *Sync Global Agent Assets* task and `devcontainer-install` fetch from: a release tag (`vX.Y.Z`) follows the `stable` channel, falling back to the tag when `stable` does not resolve; any other ref (e.g. `main`) is followed as is. | release tag the Dockerfile ships in |

#### Written by `project-init.ps1`

Regenerate the project instead of editing these.

| Variable                         | Description |
| :------------------------------- | :---------- |
| `PROJECT_NAME`                   | Project identifier. Used as the target directory in single-repo mode and to name the generated `.code-workspace` file whenever one is generated (multi-repo, or any extra workspace folders); also passed as a Dockerfile build arg so the image can pre-create `/workspace/<PROJECT_NAME>`. |
| `REPO_SOURCE` / `REPO_SOURCE_N`  | Clone URL for single-repo mode (`https://host/owner/repo.git`), or numbered clone URLs for multi-repo mode (`REPO_SOURCE_1`, `REPO_SOURCE_2`, …). Repos may span multiple git hosts — each host resolves its own token via `GIT_CLONE_TOKEN_<HOST>` (falling back to `GIT_CLONE_TOKEN`). |
| `EXTRA_FOLDER_N`                 | Numbered extra workspace folder names: `EXTRA_FOLDER_1`, `EXTRA_FOLDER_2`, … Each is already bind-mounted at `/workspace/<name>`; used to add it as a root in the generated `.code-workspace`. |
| `SSH_SIGNING`                    | Enable SSH commit signing via the forwarded host SSH agent (true/false), from the feature selection. Setup defaults it to `true`. |
| `CODING_AGENTS`                  | Space-separated IDs of the coding agents to install and configure, from the agent packs (`claude`, `codex`, `pi`), for example `"claude codex"`, written from the agents you pick; the template's `claude` is only its starting value. Only the listed agents get their CLI, settings, Herdr integration and global-asset adapters; the working-agreement mods are synced only when a listed agent loads skills through symlinks. Every agent's persistent-data category stays reachable through `devcontainer-data`, listed or not. An unknown ID stops the setup with an error naming the valid ones. A missing or empty variable means every agent, so existing projects are unchanged. |

#### Automatic

These need no variable. On a first clone, each repository checks out the branch its remote's HEAD points to, or an unborn `main` when the repository is empty; an existing repository keeps its branch and is always fast-forwarded (fast-forward only, with a warning on divergence or a detached HEAD). The clone token is always validated with `git ls-remote` when one resolves for the repository's host. The agent assets follow the channel `SCRIPTS_REF` picks.

### Following Unreleased `main`

A project builds and syncs released code by default. To follow `main` instead, set `"SCRIPTS_REF": "main"` under `build.args` in its `devcontainer.json` (or `args:` in `docker-compose.yml`) and rebuild: the image and the *Sync Global Agent Assets* task then both follow `main`.

## Package Manager Detection

When a cloned repository contains a `package.json`, the setup script automatically selects the right package manager without any configuration:

| Signal                                   | Package manager used |
| :--------------------------------------- | :------------------- |
| `packageManager` field in `package.json` | as declared          |
| `pnpm-lock.yaml` present                 | pnpm                 |
| `package-lock.json` present              | npm                  |
| `yarn.lock` present                      | yarn                 |
| No lock file found                       | npm (default)        |

The pnpm store persists between rebuilds, so packages are only downloaded once.

## Single-repo

In single-repo mode, the container mounts a single volume at `/workspace`, with the cloned repository under `/workspace/<PROJECT_NAME>`. VS Code opens that folder directly, without a `.code-workspace` file. The image pre-creates `/workspace/<PROJECT_NAME>`, so on a freshly created volume that folder already exists when VS Code first attaches — before `postCreateCommand` clones into it.

If extra workspace folders are configured, VS Code opens the shared `/workspace` root instead,
so those folders are visible in Explorer from the first attach.

## Multi-repo

During initialization entering two or more repository URLs activates multi-repo mode:

- Each repo is cloned into its own subfolder `/workspace/<REPO_NAME>` of the single `<ProjectName>-data` volume — there are no per-repo volumes.
- That volume is mounted at `/workspace` and persists the `.code-workspace` file across rebuilds.
- VS Code attaches to the shared `/workspace` root; open the generated `<ProjectName>.code-workspace` from VS Code (File › Open Workspace from File) for the multi-root view, where each repo appears as a labeled root in the Explorer.
- **Repos can span multiple git hosts** (e.g. one on GitHub, one on a private GitLab instance). Each host resolves its own clone token: set a host-specific `GIT_CLONE_TOKEN_<HOST>` in `.config/.env` for any host other than the one covered by your global `GIT_CLONE_TOKEN`. `<HOST>` is the repo's host, uppercased, with every non-alphanumeric character replaced by `_` — `gitlab.example.com` → `GIT_CLONE_TOKEN_GITLAB_EXAMPLE_COM`, `203.0.113.45:8929` → `GIT_CLONE_TOKEN_203_0_113_45_8929`. `project-init.ps1` prints the exact variable name to add as soon as you enter a non-GitHub repo URL. Example for GitHub + a private GitLab reachable at `gitlab.example.com`:

  ```bash
  # .config/.env
  GIT_CLONE_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx            # fallback, covers github.com
  GIT_CLONE_TOKEN_GITLAB_EXAMPLE_COM=glpat-xxxxxxxxxxxxxxxxxxxx       # specific to gitlab.example.com
  ```

## Extra Workspace Folders

Optionally bind-mount host folders as extra roots in the
generated `.code-workspace`. Optional and available in both single- and multi-repo mode.

For each folder, provide a host path (absolute, or relative to `%USERPROFILE%` —
validated on the spot) and a name, used as both the mount target (`/workspace/<name>`)
and the `.code-workspace` label. If Docker runs on another machine, give the folder's path
on that machine instead (e.g. `/srv/data/vault`) — it can't be checked from Windows, so it's
taken as typed. The path is recorded for the Docker context and the project in `%LOCALAPPDATA%\devkit\machines.json`,
not in `devcontainer.json`, so two projects' folders of the same name keep their own paths; to start
the project on another context, add the folder's path there under that context's `extraFolders`,
in the project's entry. Two names that differ only by case or by `-` versus `_` are refused.

## Switching the Live Machine

One project can live on several Docker contexts (say, the PC's Docker Desktop and a server), but only one copy of its data volume is live at a time. `devkit-switch`, saved once next to `devkit.ps1` and, like it, never refreshed, moves the live copy:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/stable/devkit-switch.ps1 -OutFile devkit-switch.ps1 -UseBasicParsing
powershell -ExecutionPolicy Bypass -File .\devkit-switch.ps1 adopt --project my-app --context <live context>
powershell -ExecutionPolicy Bypass -File .\devkit-switch.ps1 switch --project my-app --to <other context>
```

[Switching the Live Machine](docs/machine-switch.md) covers every command, the safety rules and the known limitations; `devkit-switch status --project <p>` prints the live machine, any pending transfer and the way out of every dead end.

## Persistent Data

Persistent tool credentials and configuration live in one shared Docker volume,
`devcontainer-shared-data`, mounted at `/var/lib/devcontainer` and reused by every project
built from this template on the same Docker host. Every declared coding agent gets its own
directory inside it; some categories are scoped to the project volume instead, and some are
reached through a managed symlink in the home directory rather than directly. Run
`devcontainer-data list` for the current set of categories.

An agent's session history, which it needs to resume a conversation (Claude's `projects` and
`file-history`, Pi's `sessions`), lives in the project volume, under `/workspace/.agent-sessions/`,
reached through a link in the agent's shared directory. Upgrade every project on a Docker host
to a release with this layout and rebuild them together: a project left on an older release
cannot write its sessions, and setup stops on a session directory that still holds data until it
is moved into the project's store.

Reset one category with `devcontainer-data reset <id>`; it clears that category's
directory after a confirmation and never removes a Docker volume. Resets that invalidate the
Herdr agent integrations re-apply them automatically. Add `--yes` for non-interactive use.

After rebuilding to receive a revised Herdr template, run `devcontainer-data update herdr` to
adopt it without silently replacing local configuration. To replace a modified configuration
without a prompt, add `--replace --yes`; every replacement backs up the local configuration
first.

If a tool suddenly behaves as if it were logged out, run `devcontainer-data status --health`
before logging in again. It is a read-only diagnostic that checks the persistent layout and
coding-agent dependencies, and suggests a safe command or an explicit manual action wherever one
exists. Add `--json` for automation. A missing managed symlink puts credentials out of reach
without touching them; `devcontainer-data repair` restores it when that is safe.

## Authentication

### Claude Authentication

Claude authentication data is stored in the `claude` category of the shared volume.

- **First use**: run `claude auth login` once inside any container to authenticate via OAuth.
- **Subsequent rebuilds**: credentials are automatically available — no re-login required.
- **Reset**: run `devcontainer-data reset claude` to force re-authentication.

### Codex Authentication

Codex authentication data and its local configuration are stored in the `codex` category
of the shared volume. This includes `auth.json`, which contains access tokens and
must never be copied into a repository or shared.

- **First use**: run `codex login` inside any container; see the Codex CLI's own documentation for its other login modes.
- **Subsequent rebuilds**: credentials and Codex configuration are automatically available — no re-login required.
- **Reset**: run `devcontainer-data reset codex` to remove the cached login and local Codex environment.

### Pi Authentication

Pi authentication data and extension packages are stored in the `pi` category of the shared
volume; its sessions are kept in the project volume.

- **First use**: run `pi` inside any container and authenticate with your chosen provider.
- **Subsequent rebuilds**: credentials, sessions and extensions are automatically available — no re-login required.
- **Reset**: run `devcontainer-data reset pi` to remove the cached login and local Pi environment.

### GitHub CLI Authentication

The **GitHub CLI** feature is always installed. Its authentication (`/root/.config/gh`) is likewise stored in the `github` category of the shared volume, shared by every project built from this template.

- **First use**: run `gh auth login` once inside any container.
- **Subsequent rebuilds**: the session is automatically available — no re-login required.
- **Reset**: run `devcontainer-data reset github` to force re-authentication.

### Opening Files and URLs in the Editor

`code <file>`, in an interactive shell and every process it starts, goes through
`devcontainer-editor`, and `gh … --web` and other tools that open a browser go through
`devcontainer-browser`; both find the live VS Code connection at each call.
So a long-lived session (Herdr, tmux, a background agent) keeps opening files and URLs after
VS Code reconnects or updates. `devcontainer-editor` only opens files in the window it came from,
adding `-r` when it is not given, and passes VS Code's queries (`--version`, `--help`,
`--list-extensions`, `--install-extension` and the like) through. It refuses with exit 1 any
argument that could open or replace a window — `-n`, a folder, a `.code-workspace` file, an
unknown option — naming it and the options it allows. It also takes `--editor <id>` (or
`DEVCONTAINER_EDITOR`) to pick the editor and `--status` to show which connection it would use
and why it skipped the others. With no VS Code window connected, both exit 3 with an error saying
where they looked; `devcontainer-browser` also prints the URL. Both exit 4 when the editor CLI
exits non-zero; for an open, VS Code's CLI does that only when it cannot reach the editor's
server. A
shell or session started before the container was rebuilt onto a release with these commands
keeps its old environment and needs one restart. `EDITOR`, `VISUAL` and `GIT_EDITOR` are left
unset, so a `git commit` run by an agent never waits on an editor tab.

Docker credentials follow the same live connection. The image sets `DOCKER_CONFIG`, so Docker
reads its config from there and ignores `~/.docker/config.json`; set `DOCKER_CONFIG` in
`containerEnv` to opt out. Registry access goes through `docker-credential-devcontainer`, which
uses the credentials of the connected VS Code window and lets Docker go on anonymously when none is
connected, so `docker login` needs a connected window. `docker-credential-devcontainer --status`
shows which connection it would use and why it skipped the others. A project generated earlier
needs the new `Dockerfile` for this.

### Global Agent Assets

The `agents` category of the shared `devcontainer-shared-data` volume, surfaced at
`/root/.agents` via a managed symlink (always on), holds machine-wide agent skills and
commands rather than credentials. It is populated by the `Framework: Sync Global Agent
Assets` task and shared by every project built from this template.

- **First use**: run the task once inside any container.
- **Update**: re-run the task; it re-fetches from the latest release (the `stable` channel), or from `SCRIPTS_REF` when that is not a release tag (see [Following Unreleased `main`](#following-unreleased-main)). When a release adds a mod, first move the project to that release: run the launcher on it again, or raise `ARG SCRIPTS_REF` in its Dockerfile, then rebuild the container, then sync. The sync script is part of the image, an older one installs only the mods it knows, with no warning, and a rebuild alone keeps the release the Dockerfile names.
- **Reset**: run `devcontainer-data reset agents` (follow it with a re-sync to repopulate).
- **Working-agreement mods**: the task also installs two Claude Code mods: `working-agreement`, which enforces the working agreement, and `working-agreement-delegation`, which adds a coordinator and its unit sessions on top of it.
  The sync never reads or writes Claude Code's settings, so whether each is enabled stays your choice; toggle one with `claude plugin disable|enable <name>@skills-dir`.
  With `working-agreement` off, `working-agreement-delegation` does not load either.
  Their options are in `/config`, kept per machine in the user settings; `verifySlots` (default 1) is
  how many runs, Verifies and merge gates the machine's Verify queue runs at once.

## SSH Commit Signing

Enabled by default. Can be toggled off during initialization.

**Prerequisites:**
- A host SSH agent running and forwarded into the container, so `SSH_AUTH_SOCK` points at a live socket. The SSH entry `devkit.ps1` writes sets `ForwardAgent yes`; with any other SSH client, connect with `ssh -A`. VS Code forwards it on attach. Some agents need their SSH agent turned on before they expose one; see the agent's own documentation.
- `GIT_SIGNING_KEY` set in your secrets `.env` file (your SSH public key, e.g. `ssh-ed25519 AAAA...`)

A commit made without a reachable agent, or with an agent that holds no key, fails with a message saying which; a Herdr pane opened in an earlier SSH session keeps signing through the agent of your latest session.


## Extending Your DevContainer

The DevContainer can be extended on demand with **skills**, **configuration file templates**,
**agent instructions**, and **workflow prompts** for common project tooling. The installers run
from a terminal inside the container; the image also ships VS Code task definitions at
`/opt/devcontainer/tasks.json`, which reach a project once copied into its `.vscode/tasks.json`.

```bash
devcontainer-install skills        # Skills
devcontainer-install configs       # Config templates
devcontainer-install agents        # Agent instruction/prompt templates
devcontainer-install agent-md      # AGENTS.md blocks and pointers
devcontainer-install interactive   # Menu over all of the above
```

A curated set of skills and commands can also be installed **machine-wide** instead of
per project, via the `Framework: Sync Global Agent Assets` task (or
`devcontainer-install sync`). They persist in the `agents` category of
the shared `devcontainer-shared-data` volume and the per-project installers then show them
as already installed.

## License

MIT — see [LICENSE](LICENSE).
