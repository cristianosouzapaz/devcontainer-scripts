# Switching the Live Machine

One project can live on several Docker contexts (say, the PC's Docker Desktop and a server), but
only one copy of its data volume is live at a time. `devkit-switch`, saved once next to
`devkit.ps1` and, like it, never refreshed, moves the live copy:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/stable/devkit-switch.ps1 -OutFile devkit-switch.ps1 -UseBasicParsing
powershell -ExecutionPolicy Bypass -File .\devkit-switch.ps1 adopt --project my-app --context <live context>
powershell -ExecutionPolicy Bypass -File .\devkit-switch.ps1 switch --project my-app --to <other context>
```

| Command | What it does |
| ------- | ------------ |
| `status --project <p>` | Read-only: the journal, the pending transfer with its next step and whether `abort` is allowed, each member and each context's marker, and the way out of every dead end |
| `adopt --context <c>` | Starts the journal on this PC, with `<c>` live; `--take-over <old id>` replaces a lost PC, `--drop <member>` gives up a lost machine |
| `switch --to <c>` | Stops the live container, copies its volume to `<c>`, makes `<c>` live and brings it up; `--overwrite-copy` replaces a copy already there |
| `copy --to <c>` | Copies the volume to `<c>` as a `copy`, then restarts the live container; the live machine does not change |
| `resume` / `abort` | Continue a pending transfer, or roll it back; `abort` is refused once the transfer is committed |
| `remove-copy --context <c>` | Removes the project's container and volume on a context that holds only a copy |

Each volume's live-copy marker reads `live`, `fenced` (a former live copy), `receiving` or
`staged` (a transfer in progress) or `copy`. The last line of every command names the live
machine, or the pending transfer to `resume`.

- A switch or a copy refuses when `projects.json` lacks the project
  or `machines.json` lacks a value `devkit.ps1 up` needs on a machine it may bring up (the target
  and the source of a switch, the source of a copy), with the line `up` prints, while an agent
  session works on the source (an agent that herdr reports in any state but `idle` or `done`, or an agent CLI running
  outside a herdr pane), when that cannot be checked, while another running container mounts
  either volume, or when the target's clock is more than 5 s off. Stopping the source also kills its background runs: a
  Verify or a merge gate settles as after a restart. A refusal on the host config, the clock or the
  target changes nothing but the project's lock file: every command but `status` creates
  `%LOCALAPPDATA%\devkit\switch\<project>.lock`, an empty file that stays and holds no state. A
  busy source writes journal records and rolls the transfer back through row R, which brings the
  source and its access back. A foreign mount, found once the source is stopped, leaves the
  transfer pending with the source stopped and fenced: finish it with `resume` or `abort`.
- **Access follows the live machine.** The switch brings the target up with `devkit.ps1 up` on
  that context, so `ssh <project>` reaches the new live machine, and it prints the
  `code --folder-uri` link that attaches VS Code there.
- **The source's container is kept**, stopped, with its volume and a `fenced` marker, so tools
  installed there by hand survive and a switch back starts it with no new setup. Starting it by
  hand, or from a VS Code Recent entry, starts no agent, warns that the copy is not live, and the
  working agreement's mod refuses every write there. A switch back to a machine whose container
  predates a definition change stops, asking for `devkit.ps1 rebuild`, which drops what was
  installed there by hand.
- **`devkit.ps1 up`, `rebuild`, `ssh-entry` and the launcher's start refuse a copy that is not
  live**, naming `devkit-switch status`; only `devkit-switch` changes which copy is live.
- **An unreadable marker on the live machine** stops every switch command there, and `devkit.ps1
  up`, `rebuild`, `ssh-entry` and the launcher's start refuse there too; `devkit-switch status`
  names the repair on that machine's line. Remove it from
  the live context, then run the command again: no marker reads as live, and the switch writes a
  new one: `docker --context <live context> run --rm -v <project>-data:/workspace busybox rm -rf /workspace/.devkit/live.json`
  (`-r` also removes a `live.json` that is a directory).
  When `/workspace/.devkit` is itself a file, remove that file instead:
  `docker --context <live context> run --rm -v <project>-data:/workspace busybox rm -f /workspace/.devkit`.

Known limitations:

- **Codex sessions do not move.** Codex keeps its resume state in SQLite files shared by every
  project on the host, which a per-project copy cannot scope, so after a switch herdr brings codex
  panes back as plain shells, and the switch says so. The conversation stays on the source
  machine: after switching back, run `codex resume` in that pane.
- **A machine given up with `adopt --drop` keeps its old marker** until it is reachable and a
  `devkit-switch` command fences it, so do not start it by hand before that.
- **Remote-helper clients reinstall their helper** on the target after a switch: it lives in the
  container's home, not in the volume, so the first attach is slow again.
