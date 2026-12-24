# devkit host commands: bring a kit project up on a Docker context with no editor, and write
# the SSH entry any client attaches through. The PC holds the one definition (the project's
# .devcontainer folder); each command names a project and a Docker context, and the lifecycle
# runs in the ephemeral runner container on that context's daemon, so neither the PC nor the
# Docker host needs Node.js. Targets Windows PowerShell 5.1 and later; ASCII only.
#
# Each command returns [pscustomobject]@{ Outcome; ExitCode; Lines }. Outcome is one of
# created, started, unchanged, definition-changed, stopped, absent, or refused.
#
# Stores on the PC, under %LOCALAPPDATA%\devkit:
#   projects.json  { "<project>": "<project folder>" }, written by project-init
#   machines.json  { "<context>": { "secretsPath": "...", "identityFile": "...",
#                                   "extraFolders": { "<project>": { "<name>": "<host path>" } } } }

# why: the published runner's digest and the content tag of the runner/ files it was built from,
#   pinned together by the release pipeline. The digest is used only while the shipped runner/
#   files still have that content tag; otherwise, when both are empty, or when its pull fails, the
#   runner is built from the files shipped beside this module, on the target daemon
$script:RunnerImage = 'ghcr.io/cristianosouzapaz/devkit-runner@sha256:59b183f076af7c4e1f3aaf9325585fd0efc955c81dbc4239a8bae8239cfeb51f'
$script:RunnerContentTag = '8fb77a153c05'

$script:SharedVolume = 'devcontainer-shared-data'

class DevkitRefusal : System.Exception {
    DevkitRefusal([string]$message) : base($message) {}
}

function Stop-Refused([string]$Message) {
    throw [DevkitRefusal]::new($Message)
}

# Get-ErrorCause: an unexpected error's own cause as one line, without PowerShell's
#   "Exception calling ..." wrapper around a .NET method's error
function Get-ErrorCause($ErrorRecord) {
    (("$($ErrorRecord.Exception.GetBaseException().Message)" -split '\r?\n')[0]).Trim().TrimEnd('.')
}

# ----- STORES ON THE PC -------------------------------------------------------

function Get-DevkitRoot {
    $root = $env:LOCALAPPDATA
    # why: LOCALAPPDATA is Windows-only; elsewhere the platform's local application data folder
    if (-not $root) { $root = [Environment]::GetFolderPath('LocalApplicationData') }
    Join-Path $root 'devkit'
}

function Read-Store([string]$Name) {
    $path = Join-Path (Get-DevkitRoot) $Name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try { [System.IO.File]::ReadAllText($path) | ConvertFrom-Json }
    catch { Stop-Refused "$path is not valid JSON: fix or delete it" }
}

# Resolve-ProjectFolder: the project's folder, from -Path or projects.json
function Resolve-ProjectFolder([string]$Project, [string]$Path) {
    if (-not $Path) {
        $projects = Read-Store 'projects.json'
        if ($projects -and $projects.$Project) { $Path = [string]$projects.$Project }
        else {
            $store = Join-Path (Get-DevkitRoot) 'projects.json'
            Stop-Refused "project $Project is not in ${store}: add it to $store"
        }
    }
    $definition = Join-Path $Path '.devcontainer'
    if (-not (Test-Path -LiteralPath (Join-Path $definition 'devcontainer.json') -PathType Leaf)) {
        Stop-Refused "$definition holds no devcontainer.json"
    }
    $definition
}

# Get-Machine: this context's per-machine values, with the project's extra-folder paths
function Get-Machine([string]$Context, [string]$Project) {
    $machines = Read-Store 'machines.json'
    $entry = $null
    if ($machines) { $entry = $machines.$Context }
    $identity = '~/.ssh/id_ed25519'
    if ($entry -and $entry.identityFile) { $identity = [string]$entry.identityFile }
    $secrets = $null
    if ($entry -and $entry.secretsPath) { $secrets = [string]$entry.secretsPath }
    $extra = @{}
    if ($entry -and $entry.extraFolders -and $entry.extraFolders.$Project) {
        foreach ($p in $entry.extraFolders.$Project.PSObject.Properties) { $extra[$p.Name] = [string]$p.Value }
    }
    [pscustomobject]@{ SecretsPath = $secrets; IdentityFile = $identity; ExtraFolders = $extra }
}

# ConvertTo-DaemonPath: a secrets or extra-folder path as the daemon resolves a bind source
# ponytail: a drive path is mapped to Docker Desktop's host mount, the only Windows daemon the
#   kit supports; a remote daemon takes POSIX paths, used verbatim
function ConvertTo-DaemonPath([string]$Path) {
    $expanded = [regex]::Replace($Path, '\$\{localEnv:([A-Za-z_][A-Za-z0-9_]*)\}', { param($m) [Environment]::GetEnvironmentVariable($m.Groups[1].Value) })
    if ($expanded -match '^([A-Za-z]):[\\/](.*)$') {
        return "/run/desktop/mnt/host/$($Matches[1].ToLower())/$($Matches[2] -replace '\\', '/')"
    }
    $expanded
}

# ----- DEFINITION -------------------------------------------------------------

# Get-DefinitionHash: SHA-256 over the definition's files, their relative paths and text with
#   CRLF read as LF, so a checkout's line endings never read as a definition change
function Get-DefinitionHash([string]$Definition) {
    $root = (Resolve-Path -LiteralPath $Definition).Path.TrimEnd('\', '/')
    # why: -Force takes dotfiles on every OS, and the ordinal sort is the same under every culture
    $items = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force)
    $rels = [string[]]@($items | ForEach-Object { $_.FullName.Substring($root.Length + 1).Replace('\', '/') })
    $fulls = [string[]]@($items | ForEach-Object { $_.FullName })
    [Array]::Sort($rels, $fulls, [StringComparer]::Ordinal)
    $text = New-Object System.Text.StringBuilder
    for ($i = 0; $i -lt $rels.Count; $i++) {
        [void]$text.Append($rels[$i]).Append("`n").Append(([System.IO.File]::ReadAllText($fulls[$i]) -replace "`r`n", "`n")).Append("`n")
    }
    Get-Sha256Hex $text.ToString()
}

function Get-Sha256Hex([string]$Text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text)) | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
}

# ----- DOCKER -----------------------------------------------------------------

function Invoke-Docker([string[]]$Argv, [switch]$StdoutOnly) {
    # why: under Windows PowerShell 5.1 a caller's Stop turns docker's stderr into a terminating NativeCommandError
    $ErrorActionPreference = 'Continue'
    # why: a CLI warning on stderr must not be read as the output of a call whose stdout is parsed
    if ($StdoutOnly) { $out = & docker @Argv 2>$null } else { $out = & docker @Argv 2>&1 }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | ForEach-Object { "$_" }); Argv = $Argv }
}

# Assert-Docker: refuses a failed docker call in one line naming its cause and what to do; docker's
#   own output never reaches the line, so the context and daemon are probed only after a failure
function Assert-Docker([string]$Context, $Result) {
    if ($Result.Code -eq 0) { return }
    if ((Invoke-Docker @('context', 'inspect', $Context)).Code -ne 0) {
        Stop-Refused "no Docker context ${Context}: run docker context ls to see yours"
    }
    if ((Invoke-Docker @('--context', $Context, 'version', '--format', '{{.Server.Version}}')).Code -ne 0) {
        Stop-Refused "the Docker daemon of context $Context is not reachable: start it, or check docker context inspect $Context"
    }
    $argv = @($Result.Argv)
    $verb = if ($argv[0] -eq '--context') { $argv[2] } else { $argv[0] }
    $shown = ($argv | ForEach-Object { if ($_ -match '\s') { "'$_'" } else { $_ } }) -join ' '
    Stop-Refused "docker $verb failed on $Context (exit $($Result.Code)): run docker $shown to see why"
}

function Resolve-Context([string]$Context) {
    if ($Context) { return $Context }
    $result = Invoke-Docker @('context', 'show')
    if ($result.Code -ne 0 -or -not $result.Out.Count) { Stop-Refused 'docker context show named no current Docker context: pass --context <context> to devkit, or -DockerContext <context> to project-init' }
    $result.Out[0].Trim()
}

# Get-Container: the project's container on the context, found by its devkit.project label, or $null
function Get-Container([string]$Context, [string]$Project) {
    # why: no quotes in the format: Windows PowerShell 5.1 strips embedded quotes from a native argument
    $result = Invoke-Docker @('--context', $Context, 'ps', '-a', '--filter', "label=devkit.project=$Project", '--format', '{{.ID}} {{.State}} {{.Labels}}')
    Assert-Docker $Context $result
    $line = @($result.Out | Where-Object { $_ -match '\S' } | Select-Object -First 1)
    if (-not $line.Count) { return $null }
    $parts = $line[0].Trim() -split ' ', 3
    $hash = ''
    if ($parts.Count -gt 2 -and $parts[2] -match 'devkit\.hash=([0-9a-f]{64})') { $hash = $Matches[1] }
    [pscustomobject]@{ Id = $parts[0]; Running = ($parts[1] -eq 'running'); Hash = $hash }
}

# Confirm-Volume: creates the named volume when the context lacks it, so Compose finds it external
function Confirm-Volume([string]$Context, [string]$Volume) {
    if ((Invoke-Docker @('--context', $Context, 'volume', 'inspect', $Volume)).Code -eq 0) { return }
    Assert-Docker $Context (Invoke-Docker @('--context', $Context, 'volume', 'create', $Volume))
}

# Get-RunnerContentTag: the content tag of the shipped runner/ files, the definition hash of that folder cut to 12
function Get-RunnerContentTag {
    (Get-DefinitionHash (Join-Path (Split-Path $PSScriptRoot) 'runner')).Substring(0, 12)
}

# Get-DevkitRunnerImage: the runner image on the context: the published digest when it was built from
#   the shipped runner/ files and pulls, else the image built from them, tagged by their content
#   so an unchanged one is reused
function Get-DevkitRunnerImage([string]$Context) {
    $content = Get-RunnerContentTag
    if ($script:RunnerImage -and $script:RunnerContentTag -eq $content -and
        (Invoke-Docker @('--context', $Context, 'pull', $script:RunnerImage)).Code -eq 0) {
        return $script:RunnerImage
    }
    $tag = "devkit-runner:$content"
    if ((Invoke-Docker @('--context', $Context, 'image', 'inspect', $tag)).Code -eq 0) { return $tag }
    Assert-Docker $Context (Invoke-Docker @('--context', $Context, 'build', '-t', $tag, (Join-Path (Split-Path $PSScriptRoot) 'runner')))
    $tag
}

# Get-ExtraFolderEnv: the runner environment for the definition's extra-folder mounts, each
#   source ${localEnv:DEVKIT_EXTRA_<NAME>} set to this context's path for the project's folder
function Get-ExtraFolderEnv([string]$Definition, [string]$Context, [string]$Project, $Machine) {
    $config = [System.IO.File]::ReadAllText((Join-Path $Definition 'devcontainer.json'))
    $pairs = @()
    foreach ($m in [regex]::Matches($config, 'source=\$\{localEnv:(DEVKIT_EXTRA_[A-Za-z0-9_]+)\},target=/workspace/([A-Za-z0-9_-]+)')) {
        $name = $m.Groups[2].Value
        if (-not $Machine.ExtraFolders.ContainsKey($name)) {
            Stop-Refused "extra folder $name has no path for context $Context in $(Join-Path (Get-DevkitRoot) 'machines.json')"
        }
        $pairs += @('-e', "$($m.Groups[1].Value)=$(ConvertTo-DaemonPath $Machine.ExtraFolders[$name])")
    }
    $pairs
}

# ----- SETUP OUTPUT -----------------------------------------------------------

# New-SetupStream: the state Read-CliEvent keeps across one run of the devcontainer CLI
function New-SetupStream {
    # why: colour only on a console that renders it, never redirected, and never under NO_COLOR
    $color = $Host.UI.SupportsVirtualTerminal -and -not [Console]::IsOutputRedirected -and -not $env:NO_COLOR
    @{ InPhase = $false; Buffer = ''; PhaseFailed = $false; Outcome = $null; Error = ''; Color = $color }
}

# Write-SetupLine: prints one line of setup output as a terminal would show it: only the text after
#   its last carriage return, with every escape sequence but colour removed, and colour too unless allowed
function Write-SetupLine($Stream, [string]$Line) {
    $line = $Line.TrimEnd("`r")
    $line = $line.Substring($line.LastIndexOf("`r") + 1)
    $line = [regex]::Replace($line, '\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*([A-Za-z])', {
        param($m) if ($m.Groups[1].Value -eq 'm' -and $Stream.Color) { $m.Value } else { '' }
    })
    Write-Host $line
}

# Read-CliEvent: takes one line of the CLI's output: prints the lifecycle phases' output line by
#   line as it arrives, and keeps the outcome, whether a phase failed and the last ERROR line
# Notes: the CLI's JSON events go to its stderr and its outcome to its stdout; lines that are not
#   JSON (a Node stack trace) and event types the host does not know are skipped.
function Read-CliEvent($Stream, [string]$Line) {
    if (-not $Line.StartsWith('{')) { return }
    try { $e = $Line | ConvertFrom-Json } catch { return }
    if ($e.outcome) { $Stream.Outcome = $e; return }
    if ($e.type -eq 'progress') {
        if ($e.status -eq 'running' -and $e.name -like 'Running *') { $Stream.InPhase = $true; return }
        if ($Stream.InPhase -and $e.status -in @('succeeded', 'failed')) {
            if ($Stream.Buffer) { Write-SetupLine $Stream $Stream.Buffer }
            $Stream.Buffer = ''
            $Stream.InPhase = $false
            if ($e.status -eq 'failed') { $Stream.PhaseFailed = $true }
        }
        return
    }
    if ($e.type -ne 'raw') { return }
    if (-not $Stream.InPhase) {
        foreach ($l in ([string]$e.text -split "`n")) { if ($l -match '^ERROR: (.+)') { $Stream.Error = $Matches[1] } }
        return
    }
    $parts = ($Stream.Buffer + [string]$e.text) -split "`n"
    for ($i = 0; $i -lt $parts.Count - 1; $i++) { Write-SetupLine $Stream $parts[$i] }
    $Stream.Buffer = $parts[-1]
}

# Get-CliCause: the cause of a CLI failure before setup as one short line: the outcome's
#   description with the build's last ERROR line, else its message
function Get-CliCause($Stream) {
    $cause = ''
    if ($Stream.Outcome) {
        $cause = [string]$Stream.Outcome.description
        if ($cause -and $Stream.Error) { $cause = "$($cause.TrimEnd('.')): $($Stream.Error)" }
        if (-not $cause) { $cause = [string]$Stream.Outcome.message }
    }
    if (-not $cause) { $cause = $Stream.Error }
    if (-not $cause) { return 'it reported no outcome' }
    $cause = ([regex]::Replace($cause, '\x1b\[[0-9;?]*[A-Za-z]', '') -replace '[\r\n]+', ' ').Trim()
    # ponytail: a fixed cut keeps the refusal one line; the full output is one docker logs away only while the runner lives
    if ($cause.Length -gt 200) { $cause = $cause.Substring(0, 197) + '...' }
    $cause
}

# Invoke-Runner: runs the devcontainer CLI in the runner on the context against an upload of
#   the definition, printing the setup's output as it runs; succeeds only on the CLI's success outcome
function Invoke-Runner([string]$Context, [string]$Project, [string]$Definition, [string]$Hash, $Machine, [string[]]$ExtraEnv) {
    $image = Get-DevkitRunnerImage $Context
    # why: a workspace path per project, since the CLI names the Dockerfile variant's image after it
    $workspace = "/project/$Project"
    $created = Invoke-Docker (@(
        '--context', $Context, 'create',
        '-v', '/var/run/docker.sock:/var/run/docker.sock',
        '-e', "DEVKIT_SECRETS_PATH=$(ConvertTo-DaemonPath $Machine.SecretsPath)",
        '-e', "COMPOSE_PROJECT_NAME=$Project") + $ExtraEnv + @(
        '-w', $workspace,
        $image,
        'devcontainer', 'up', '--workspace-folder', $workspace,
        '--id-label', "devkit.project=$Project", '--id-label', "devkit.hash=$Hash",
        '--mount-workspace-git-root', 'false', '--log-format', 'json'))
    Assert-Docker $Context $created
    $id = $created.Out[-1].Trim()
    $stream = New-SetupStream
    $code = 1
    $encoding = [Console]::OutputEncoding
    try {
        Assert-Docker $Context (Invoke-Docker @('--context', $Context, 'cp', $Definition, "${id}:$workspace/.devcontainer"))
        # why: the setup's lines are UTF-8, which the console's own code page would garble
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        $ErrorActionPreference = 'Continue'
        & docker --context $Context start -a $id 2>&1 | ForEach-Object { Read-CliEvent $stream "$_" }
        $code = $LASTEXITCODE
        # why: a phase cut off with no end event (the CLI or runner killed) still shows its last partial line
        if ($stream.InPhase -and $stream.Buffer) { Write-SetupLine $stream $stream.Buffer }
    } finally {
        [Console]::OutputEncoding = $encoding
        Invoke-Docker @('--context', $Context, 'rm', '-f', $id) | Out-Null
        if ($code -ne 0 -or -not $stream.Outcome -or $stream.Outcome.outcome -ne 'success') {
            # why: the CLI labels the container before setup runs; one left behind would read as
            #   unchanged and never run setup again, so it goes even on Ctrl+C. The volumes are kept.
            $left = Get-Container $Context $Project
            if ($left) { Invoke-Docker @('--context', $Context, 'rm', '-f', $left.Id) | Out-Null }
        }
    }
    if ($code -eq 0 -and $stream.Outcome -and $stream.Outcome.outcome -eq 'success') { return }
    if ($stream.PhaseFailed) { Stop-Refused "setup failed on ${Context}: see its output above; fix the cause and run up" }
    Stop-Refused "the devcontainer CLI failed on ${Context}: $(Get-CliCause $stream): fix the cause and run up"
}

# ----- LIVE COPY --------------------------------------------------------------

# why: prints the marker; no output when .devkit is absent or holds no live.json; fails when it cannot be
#   judged (.devkit a file, live.json empty or only whitespace). No embedded double quotes: PS 5.1 strips
#   them from a native argument
$script:MarkerRead = 'f=/workspace/.devkit/live.json; [ -e /workspace/.devkit ] || exit 0; [ -d /workspace/.devkit ] || exit 1; [ -e $f ] || exit 0; grep -q ''[^[:space:]]'' $f || exit 1; cat $f'

<#
.SYNOPSIS
    The live-copy marker from its text, or a marker whose state is unreadable.
#>
function ConvertFrom-Marker([string]$Line) {
    try {
        $marker = $Line | ConvertFrom-Json
        if ($marker.state -is [string] -and $marker.state -cmatch '^[a-z]+$') { return $marker }
    } catch { }
    [pscustomobject]@{ projectId = $null; controllerId = $null; epoch = 0; transferId = $null; state = 'unreadable' }
}

# Assert-LiveCopy: refuses the project on the context unless its volume is absent, holds no marker,
#   or is marked live; only devkit-switch changes which copy is live
function Assert-LiveCopy([string]$Project, [string]$Context) {
    $volume = "$Project-data"
    # why: ls succeeds with no output on an absent volume and fails only on a failed call, so only an absent volume proceeds
    $list = Invoke-Docker @('--context', $Context, 'volume', 'ls', '-q', '--filter', "name=^$volume$") -StdoutOnly
    Assert-Docker $Context $list
    if ($list.Out -cnotcontains $volume) { return }
    $read = Invoke-DevkitHelper $Context $volume @('sh', '-c', $script:MarkerRead) -StdoutOnly
    $text = ($read.Out -join "`n").Trim()
    if ($read.Code -eq 0 -and -not $text) { return }
    $state = 'unreadable'
    if ($read.Code -eq 0) { $state = (ConvertFrom-Marker $text).state }
    if ($state -ceq 'live') { return }
    if ($state -ceq 'unreadable') {
        Stop-Refused "$Project on $Context cannot be confirmed as the live copy (its live-copy marker is unreadable): run devkit-switch status --project $Project to see the repair"
    }
    Stop-Refused "$Project on $Context is not the live copy (its live-copy marker reads $state): run devkit-switch status --project $Project to see which machine is live"
}

# ----- COMMANDS ---------------------------------------------------------------

function Invoke-HostCommand([string]$Command, [scriptblock]$Body) {
    $lines = New-Object System.Collections.Generic.List[string]
    try {
        if (-not (Get-Command docker -ErrorAction Ignore)) {
            Stop-Refused 'the Docker CLI is not installed or not on PATH: install Docker and open a new terminal'
        }
        $outcome = & $Body $lines
        $code = 0
        if ($outcome -eq 'definition-changed') { $code = 1 }
        [pscustomobject]@{ Outcome = $outcome; ExitCode = $code; Lines = @($lines) }
    } catch [DevkitRefusal] {
        $lines.Add("refused: $($_.Exception.Message)")
        [pscustomobject]@{ Outcome = 'refused'; ExitCode = 2; Lines = @($lines) }
    } catch {
        # why: any other failure (a locked or unwritable file) still ends in one line, never an error record
        $lines.Clear()
        $lines.Add("refused: $(Get-ErrorCause $_): run $Command again")
        [pscustomobject]@{ Outcome = 'refused'; ExitCode = 2; Lines = @($lines) }
    }
}

function Assert-ProjectName([string]$Project) {
    # why: project-init's name rule; the name becomes a container, volume and SSH host name
    if ($Project -notmatch '^[A-Za-z0-9][A-Za-z0-9-]*$') { Stop-Refused "invalid project name '$Project'" }
}

<#
.SYNOPSIS
    Refuses, before any Docker call, a host config that cannot bring the project up on the context:
    projects.json (or -Path) names its folder, and machines.json gives the context a secretsPath and
    a path for every extra folder the definition mounts. Returns the definition folder, the
    context's machine values and the runner's extra-folder environment.
#>
function Assert-DevkitHostConfig([string]$Project, [string]$Context, [string]$Path) {
    $definition = Resolve-ProjectFolder $Project $Path
    $machine = Get-Machine $Context $Project
    if (-not $machine.SecretsPath) {
        Stop-Refused "context $Context has no secretsPath in $(Join-Path (Get-DevkitRoot) 'machines.json')"
    }
    $extraEnv = @(Get-ExtraFolderEnv $definition $Context $Project $machine)
    [pscustomobject]@{ Definition = $definition; Machine = $machine; ExtraEnv = $extraEnv }
}

# Invoke-UpAndPublish: brings the container up, then writes its SSH entry and VS Code's attach config
function Invoke-UpAndPublish([string]$Project, [string]$Context, [string]$Path, [bool]$Rebuild, $Lines) {
    Assert-ProjectName $Project
    $Context = Resolve-Context $Context
    # why: refused before any rm -f or volume step, so a refused rebuild leaves the container
    $config = Assert-DevkitHostConfig $Project $Context $Path
    Assert-LiveCopy $Project $Context
    $outcome = Invoke-Up $Project $Context $config $Rebuild $Lines
    if ($outcome -ne 'definition-changed') { Publish-Access $Project $Context $Lines }
    $outcome
}

function Invoke-Up([string]$Project, [string]$Context, $Config, [bool]$Rebuild, $Lines) {
    $definition = $Config.Definition
    $machine = $Config.Machine
    $extraEnv = $Config.ExtraEnv
    $hash = Get-DefinitionHash $definition
    $container = Get-Container $Context $Project
    if ($container -and -not $Rebuild) {
        if ($container.Hash -ne $hash) {
            $Lines.Add("${Project} on ${Context}: definition changed - run rebuild")
            return 'definition-changed'
        }
        if ($container.Running) {
            $Lines.Add("${Project} on ${Context}: running, unchanged")
            return 'unchanged'
        }
        Assert-Docker $Context (Invoke-Docker @('--context', $Context, 'start', $container.Id))
        $Lines.Add("${Project} on ${Context}: started")
        return 'started'
    }
    # why: the volume steps are idempotent and run before the rm -f, so a refusal changes nothing
    Confirm-Volume $Context "$Project-data"
    # why: Docker copies the image's /workspace/<project> only into an empty volume; one already
    #   holding data (e.g. the switch's .devkit) would lack it and the CLI's chdir fails. An empty
    #   volume is left empty, so it keeps that copy. No embedded quotes: PS 5.1 strips them.
    $folder = Invoke-DevkitHelper $Context "$Project-data" @('sh', '-c', 'ls -A /workspace | grep -q . || exit 0; mkdir -p $1', '-', "/workspace/$Project")
    Assert-Docker $Context $folder
    Confirm-Volume $Context $script:SharedVolume
    if ($container) {
        # why: the CLI finds a container by all its id labels, so one with an old hash label is
        #   removed here; the volumes are kept
        Assert-Docker $Context (Invoke-Docker @('--context', $Context, 'rm', '-f', $container.Id))
    }
    Invoke-Runner $Context $Project $definition $hash $machine $extraEnv
    $Lines.Add("${Project} on ${Context}: created")
    'created'
}

<#
.SYNOPSIS
    Brings the project up on the context: creates its container when absent, starts it when
    stopped, and refuses when its definition changed since it was created.
#>
function Invoke-DevkitUp([string]$Project, [string]$Context, [string]$Path) {
    Invoke-HostCommand 'up' { param($lines) Invoke-UpAndPublish $Project $Context $Path $false $lines }
}

<#
.SYNOPSIS
    Recreates the project's container from its current definition; its volumes are kept.
#>
function Invoke-DevkitRebuild([string]$Project, [string]$Context, [string]$Path) {
    Invoke-HostCommand 'rebuild' { param($lines) Invoke-UpAndPublish $Project $Context $Path $true $lines }
}

<#
.SYNOPSIS
    Stops the project's container.
#>
function Invoke-DevkitStop([string]$Project, [string]$Context) {
    Invoke-HostCommand 'stop' {
        param($lines)
        Assert-ProjectName $Project
        $ctx = Resolve-Context $Context
        $container = Get-Container $ctx $Project
        if (-not $container) { $lines.Add("${Project} on ${ctx}: absent"); return 'absent' }
        if ($container.Running) {
            Assert-Docker $ctx (Invoke-Docker @('--context', $ctx, 'stop', $container.Id))
        }
        $lines.Add("${Project} on ${ctx}: stopped")
        'stopped'
    }
}

<#
.SYNOPSIS
    Reports whether the project's container exists, runs and matches the current definition:
    absent, definition-changed, stopped, or unchanged (running and matching).
#>
function Invoke-DevkitStatus([string]$Project, [string]$Context, [string]$Path) {
    Invoke-HostCommand 'status' {
        param($lines)
        Assert-ProjectName $Project
        $definition = Resolve-ProjectFolder $Project $Path
        $ctx = Resolve-Context $Context
        $container = Get-Container $ctx $Project
        if (-not $container) { $lines.Add("${Project} on ${ctx}: absent"); return 'absent' }
        $current = $container.Hash -eq (Get-DefinitionHash $definition)
        $state = if ($container.Running) { 'running' } else { 'stopped' }
        $match = if ($current) { 'matches' } else { 'changed - run rebuild' }
        $lines.Add("${Project} on ${ctx}: $state, definition $match")
        if (-not $current) { return 'definition-changed' }
        if (-not $container.Running) { return 'stopped' }
        'unchanged'
    }
}

# Set-FileText: writes the file whole through a temp file, so a reader never sees it half written
function Set-FileText([string]$Path, [string]$Text) {
    New-Item -ItemType Directory -Force -Path (Split-Path $Path) | Out-Null
    $tmp = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
    [System.IO.File]::WriteAllText($tmp, $Text)
    if (Test-Path -LiteralPath $Path) { [System.IO.File]::Replace($tmp, $Path, [NullString]::Value) }
    else { [System.IO.File]::Move($tmp, $Path) }
}

function Get-FileText([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) { return ([System.IO.File]::ReadAllText($Path) -replace "`r`n", "`n") }
    ''
}

<#
.SYNOPSIS
    Writes the project's SSH entry for the context: a Host block in ~/.ssh/devkit/config, reached
    through an `sshd -i` ProxyCommand, the container's host key in ~/.ssh/devkit/known_hosts under
    the entry's HostKeyAlias, and the Include line in ~/.ssh/config. The container must run.
#>
function Invoke-DevkitSshEntry([string]$Project, [string]$Context) {
    Invoke-HostCommand 'ssh-entry' {
        param($lines)
        Assert-ProjectName $Project
        $ctx = Resolve-Context $Context
        Assert-LiveCopy $Project $ctx
        Write-SshEntry $Project $ctx $lines
    }
}

# Write-SshEntry: the body of ssh-entry, which up and rebuild also run once the container is up
function Write-SshEntry([string]$Project, [string]$ctx, $lines) {
    $container = Get-Container $ctx $Project
    if (-not $container -or -not $container.Running) { Stop-Refused "$Project is not running on ${ctx}: run up first" }
    $key = Invoke-Docker @('--context', $ctx, 'exec', $container.Id, 'cat', '/var/lib/devcontainer/ssh/ssh_host_ed25519_key.pub')
    $keyLine = @($key.Out | Where-Object { $_ -match '^ssh-ed25519 \S+' } | Select-Object -First 1)
    if ($key.Code -ne 0 -or -not $keyLine.Count) { Stop-Refused "$Project has no SSH host key: rebuild it with this kit release" }
    $alias = "$Project.$ctx"
    $identity = (Get-Machine $ctx).IdentityFile
    $proxy = "docker --context $ctx exec -i $Project /usr/sbin/sshd -i"
    $inspect = Invoke-Docker @('context', 'inspect', $ctx, '--format', '{{.Endpoints.docker.Host}}')
    $endpoint = @($inspect.Out | Where-Object { $_ -match '^[a-z]+://' } | Select-Object -First 1)
    Assert-Docker $ctx $inspect
    if (-not $endpoint.Count) { Stop-Refused "docker context inspect $ctx gave no endpoint" }
    if ($endpoint[0] -match '^ssh://') {
        # why: docker.exe as an ssh.exe ProxyCommand child hangs on Windows, so an ssh:// daemon is reached by ssh itself
        $uri = [uri]$endpoint[0]
        $proxy = 'ssh -o BatchMode=yes'
        if ($uri.Port -gt 0) { $proxy += " -p $($uri.Port)" }
        $target = $uri.Host
        if ($uri.UserInfo) { $target = "$($uri.UserInfo)@$target" }
        $proxy += " -- $target docker exec -i $Project /usr/sbin/sshd -i"
    }

    $home_ = $env:USERPROFILE
    if (-not $home_) { $home_ = $HOME }
    $sshDir = Join-Path $home_ '.ssh'
    $devkitDir = Join-Path $sshDir 'devkit'

    $knownPath = Join-Path $devkitDir 'known_hosts'
    $known = @((Get-FileText $knownPath) -split "`n" | Where-Object { $_ -and -not $_.StartsWith("$alias ") })
    $known += "$alias $(($keyLine[0] -split ' ')[0..1] -join ' ')"
    $knownText = ($known -join "`n") + "`n"

    $begin = "# devkit:begin $Project"
    $end = "# devkit:end $Project"
    $block = @(
        $begin,
        "Host $Project",
        "    HostName $Project",
        '    User root',
        "    ProxyCommand $proxy",
        "    HostKeyAlias $alias",
        "    UserKnownHostsFile `"$($knownPath -replace '\\', '/')`"",
        '    StrictHostKeyChecking yes',
        '    IdentitiesOnly yes',
        "    IdentityFile `"$identity`"",
        '    ForwardAgent yes',
        $end
    ) -join "`n"
    $configPath = Join-Path $devkitDir 'config'
    $config = Get-FileText $configPath
    $pattern = '(?s)' + [regex]::Escape($begin) + '.*?' + [regex]::Escape($end) + '\n?'
    $rest = ([regex]::Replace($config, $pattern, '')).TrimEnd("`n")
    $configText = (@($rest, $block) | Where-Object { $_ }) -join "`n`n"
    $configText += "`n"

    $mainPath = Join-Path $sshDir 'config'
    $main = Get-FileText $mainPath
    $include = 'Include devkit/config'
    $hasInclude = @($main -split "`n" | Where-Object { $_.Trim() -eq $include }).Count -gt 0

    $changed = ($knownText -ne (Get-FileText $knownPath)) -or ($configText -ne $config) -or -not $hasInclude
    if ($knownText -ne (Get-FileText $knownPath)) { Set-FileText $knownPath $knownText }
    if ($configText -ne $config) { Set-FileText $configPath $configText }
    # why: an Include applies only to the Host blocks after it, so it goes first
    if (-not $hasInclude) { Set-FileText $mainPath ("$include`n" + $main) }

    $lines.Add("ssh $Project -> $Project on $ctx (host key alias $alias)")
    if ($changed) { return 'created' }
    'unchanged'
}

# Set-VsCodeAttachConfig: when VS Code's Dev Containers store exists, writes the container's named
#   configuration, so attaching to it opens its workspace folder and runs the kit's attach hooks
function Set-VsCodeAttachConfig([string]$Project) {
    if (-not $env:APPDATA) { return }
    $store = Join-Path (Join-Path (Join-Path (Join-Path $env:APPDATA 'Code') 'User') 'globalStorage') 'ms-vscode-remote.remote-containers'
    if (-not (Test-Path -LiteralPath $store -PathType Container)) { return }
    $path = Join-Path (Join-Path $store 'nameConfigs') "$Project.json"
    $text = "{`n    `"workspaceFolder`": `"/workspace/$Project`",`n    `"postAttachCommand`": `"/usr/local/bin/devcontainer-attach`"`n}`n"
    if ((Get-FileText $path) -ne $text) { Set-FileText $path $text }
}

# Publish-Access: once up or rebuild has the container up, writes its SSH entry and VS Code's
#   attach config; a refusal replaces the result line, so it stays the command's one line
function Publish-Access([string]$Project, [string]$Context, $Lines) {
    try { Write-SshEntry $Project $Context (New-Object System.Collections.Generic.List[string]) | Out-Null }
    catch [DevkitRefusal] {
        $Lines.Clear()
        $cause = $_.Exception.Message
        # why: a cause that names its own next step keeps it alone; "run up again" cannot fix an old-kit container
        if ($cause -notmatch ': ') { $cause += ': fix it and run up again' }
        Stop-Refused "$Project is up on $Context, but its SSH entry was not written: $cause"
    }
    catch {
        # why: an unexpected error (an unwritable ~/.ssh/config) still says the container is up
        $Lines.Clear()
        Stop-Refused "$Project is up on $Context, but its SSH entry was not written: $(Get-ErrorCause $_): fix it and run up again"
    }
    Set-VsCodeAttachConfig $Project
}

<#
.SYNOPSIS
    The link that opens the project's container in VS Code: code --folder-uri <uri>. Given a
    context, the link names it, since Dev Containers reads an attached container's Docker context
    from the link's settings.
#>
function Get-DevkitAttachUri([string]$Project, [string]$Context) {
    $authority = [ordered]@{ containerName = "/$Project" }
    if ($Context) { $authority.settings = [ordered]@{ context = $Context } }
    $json = ConvertTo-Json -InputObject $authority -Compress
    $hex = -join ([System.Text.Encoding]::UTF8.GetBytes($json) | ForEach-Object { $_.ToString('x2') })
    "vscode-remote://attached-container+$hex/workspace/$Project"
}

<#
.SYNOPSIS
    Runs a command in the runner image as a helper container with a named volume mounted at
    /workspace, on the context; the runner ships GNU tar, coreutils and findutils.
#>
function Invoke-DevkitHelper([string]$Context, [string]$Volume, [string[]]$Command, [switch]$StdoutOnly) {
    $ctx = Resolve-Context $Context
    Invoke-Docker (@('--context', $ctx, 'run', '--rm', '-v', "${Volume}:/workspace", (Get-DevkitRunnerImage $ctx)) + $Command) -StdoutOnly:$StdoutOnly
}

# ----- ENTRY ------------------------------------------------------------------

# Invoke-Devkit: runs one command line: <up|rebuild|stop|status|ssh-entry> --project <p>
#   [--context <c>] [--path <folder>]
function Invoke-Devkit([string[]]$Argv) {
    $options = @{}
    $command = $null
    for ($i = 0; $i -lt $Argv.Count; $i++) {
        $arg = $Argv[$i]
        if ($arg -match '^--?(project|context|path)$' -and $i + 1 -lt $Argv.Count) {
            $options[$Matches[1].ToLower()] = $Argv[$i + 1]
            $i++
        } elseif (-not $command) { $command = $arg }
        else { $command = '?' }
    }
    switch ($command) {
        'up' { return Invoke-DevkitUp $options['project'] $options['context'] $options['path'] }
        'rebuild' { return Invoke-DevkitRebuild $options['project'] $options['context'] $options['path'] }
        'stop' { return Invoke-DevkitStop $options['project'] $options['context'] }
        'status' { return Invoke-DevkitStatus $options['project'] $options['context'] $options['path'] }
        'ssh-entry' { return Invoke-DevkitSshEntry $options['project'] $options['context'] }
    }
    [pscustomobject]@{ Outcome = 'refused'; ExitCode = 2; Lines = @('usage: devkit <up|rebuild|stop|status|ssh-entry> --project <name> [--context <context>] [--path <project folder>]') }
}

Export-ModuleMember -Function Invoke-Devkit, Invoke-DevkitUp, Invoke-DevkitRebuild, Invoke-DevkitStop, Invoke-DevkitStatus, Invoke-DevkitSshEntry, Invoke-DevkitHelper, Get-DevkitRunnerImage,
    Assert-DevkitHostConfig, ConvertFrom-Marker, Get-DevkitAttachUri
