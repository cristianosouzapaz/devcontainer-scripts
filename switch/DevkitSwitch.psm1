# devkit-switch controller core: the commands the Windows PC (the controller) runs to say which
# Docker context holds the live copy of a project. The journal on this PC is the authority; the
# live-copy marker in each project volume is written only through the volume helper's
# compare-and-write. Targets Windows PowerShell 5.1 and later; ASCII only.

# why: one pin; the helper script travels base64-encoded as one argument because Windows
#   PowerShell 5.1 mangles embedded quotes in native arguments and writes CRLF to native stdin
$script:HelperImage = 'busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec'

$script:HelperBoot = 'echo $0 | base64 -d | sh -s -- $@'

class DevkitRefusal : System.Exception {
    DevkitRefusal([string]$message) : base($message) {}
}

function Stop-Refused([string]$Message) {
    throw [DevkitRefusal]::new($Message)
}

# DevkitStopped: a transfer step stopped on a cause the user fixes before resume; its line is printed as given
class DevkitStopped : DevkitRefusal {
    DevkitStopped([string]$message) : base($message) {}
}

# DevkitBusy: the source's idle check refused
class DevkitBusy : DevkitRefusal {
    DevkitBusy([string]$message) : base($message) {}
}

# why: the host commands bring a project up and stop it on either end of a transfer; without -Force,
#   so an instance already loaded is reused
Import-Module (Join-Path (Split-Path $PSScriptRoot) 'host/DevkitHost.psm1')

# ----- STORES ON THE PC -------------------------------------------------------

function Get-DevkitRoot {
    Join-Path $env:LOCALAPPDATA 'devkit'
}

function Get-SwitchRoot {
    Join-Path (Get-DevkitRoot) 'switch'
}

# Get-ControllerId: this PC's controller GUID, created once unless -NoCreate, which returns $null
#   when there is none
function Get-ControllerId([switch]$NoCreate) {
    $path = Join-Path (Get-DevkitRoot) 'controller-id'
    if (-not (Test-Path -LiteralPath $path)) {
        if ($NoCreate) { return $null }
        New-Item -ItemType Directory -Force -Path (Split-Path $path) | Out-Null
        # why: written whole to a temp file and moved in, so the id file is never seen empty
        $tmp = "$path.$([guid]::NewGuid().ToString('N')).tmp"
        [System.IO.File]::WriteAllText($tmp, [guid]::NewGuid().ToString())
        try { [System.IO.File]::Move($tmp, $path) }
        catch [System.IO.IOException] {
            # why: another process created it first; its id is the one
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
    $id = ([System.IO.File]::ReadAllText($path)).Trim()
    $guid = [guid]::Empty
    # why: an empty id would vanish as a native argument under Windows PowerShell 5.1 and shift the helper's
    if (-not [guid]::TryParse($id, [ref]$guid)) { Stop-Refused "$path does not hold a GUID: restore this PC's controller id" }
    $id
}

# Enter-SwitchLock: takes the project's exclusive OS lock, freed by the OS when this process ends
function Enter-SwitchLock([string]$Project) {
    $root = Get-SwitchRoot
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    try {
        [System.IO.File]::Open((Join-Path $root "$Project.lock"), [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch [System.IO.IOException] {
        Stop-Refused 'another switch is running'
    }
}

function Get-Sha256Hex([string]$Text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text)) | ForEach-Object { $_.ToString('x2') })
    } finally { $sha.Dispose() }
}

# Read-Journal: the state of the highest record whose checksum verifies, or $null
function Read-Journal([string]$Dir) {
    if (-not (Test-Path -LiteralPath $Dir)) { return $null }
    $records = @(Get-ChildItem -LiteralPath $Dir -File | Where-Object { $_.Name -match '^\d{6}\.json$' } | Sort-Object Name -Descending)
    foreach ($record in $records) {
        $text = [System.IO.File]::ReadAllText($record.FullName)
        if ($text -notmatch '^(\{.*),"checksum":"([0-9a-f]{64})"\}\s*$') { continue }
        $body = $Matches[1] + '}'
        if ((Get-Sha256Hex $body) -ne $Matches[2]) { continue }
        try { $parsed = $body | ConvertFrom-Json } catch { continue }
        $state = $parsed.state
        $state | Add-Member -NotePropertyName dir -NotePropertyValue $Dir -Force
        return $state
    }
    $null
}

# Write-JournalRecord: creates the next record, flushed, never overwriting one
function Write-JournalRecord([string]$Dir, $State) {
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    $last = @(Get-ChildItem -LiteralPath $Dir -File | Where-Object { $_.Name -match '^\d{6}\.json$' } | Sort-Object Name -Descending | Select-Object -First 1)
    $seq = 1
    if ($last.Count) { $seq = [int]$last[0].BaseName + 1 }
    $clean = $State | Select-Object -Property * -ExcludeProperty dir
    $body = '{"seq":' + $seq + ',"state":' + (ConvertTo-Json -InputObject $clean -Depth 10 -Compress) + '}'
    $text = $body.Substring(0, $body.Length - 1) + ',"checksum":"' + (Get-Sha256Hex $body) + '"}'
    $stream = [System.IO.File]::Open((Join-Path $Dir ('{0:D6}.json' -f $seq)), [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
}

# Find-Journal: the current state of the project's journal, found by its project name, or $null
function Find-Journal([string]$Project) {
    $root = Get-SwitchRoot
    if (-not (Test-Path -LiteralPath $root)) { return $null }
    foreach ($dir in @(Get-ChildItem -LiteralPath $root -Directory)) {
        $state = Read-Journal $dir.FullName
        if ($state -and $state.project -eq $Project) { return $state }
    }
    $null
}

# ----- DOCKER -----------------------------------------------------------------

function Invoke-Docker([string[]]$Argv) {
    # why: under Windows PowerShell 5.1 a caller's Stop turns docker's stderr into a terminating NativeCommandError
    $ErrorActionPreference = 'Continue'
    $out = & docker @Argv 2>$null
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | ForEach-Object { "$_" }) }
}

# Invoke-ExecutionState: the OS boundary that keeps the PC from idle sleep (SetThreadExecutionState); a no-op off Windows
function Invoke-ExecutionState([uint32]$Flags) {
    if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) { return }
    if (-not ('Devkit.Power' -as [type])) {
        Add-Type -Namespace Devkit -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
    }
    [Devkit.Power]::SetThreadExecutionState($Flags) | Out-Null
}

function Get-ContextNames {
    $result = Invoke-Docker @('context', 'ls', '--format', '{{.Name}}')
    if ($result.Code -ne 0) { Stop-Refused 'docker context ls failed' }
    @($result.Out | Where-Object { $_ } | Sort-Object)
}

function Invoke-Helper([string]$Context, [string]$Volume, [string[]]$HelperArgs) {
    $script = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'volume-helper')) -replace "`r`n", "`n"
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($script))
    Invoke-Docker (@('--context', $Context, 'run', '--rm', '-v', "${Volume}:/workspace", $script:HelperImage, 'sh', '-c', $script:HelperBoot, $encoded) + $HelperArgs)
}

# Get-Probe: what a context shows of the project volume; the volume is inspected before any
#   mount, so an absent volume is never created
function Get-Probe([hashtable]$Cache, [string]$Context, [string]$Volume) {
    if ($Cache.ContainsKey($Context)) { return $Cache[$Context] }
    $probe = [pscustomobject]@{ Context = $Context; Reachable = $false; EngineId = $null; Volume = $false; ProjectId = $null; Marker = $null; ReadFailed = $false; Data = $false; Codex = $false }
    $info = Invoke-Docker @('--context', $Context, 'info', '--format', '{{.ID}}')
    if ($info.Code -eq 0 -and $info.Out.Count -and $info.Out[0]) {
        $probe.Reachable = $true
        $probe.EngineId = $info.Out[0].Trim()
        if ((Invoke-Docker @('--context', $Context, 'volume', 'inspect', $Volume)).Code -eq 0) {
            $probe.Volume = $true
            $read = Invoke-Helper $Context $Volume @('read')
            if ($read.Code -ne 0) {
                $probe.ReadFailed = $true
                $probe.Marker = ConvertFrom-Marker ''
            } else {
                foreach ($line in $read.Out) {
                    if ($line -match '^P (.+)$') { $probe.ProjectId = $Matches[1].Trim() }
                    elseif ($line -match '^M (.*)$') { $probe.Marker = ConvertFrom-Marker $Matches[1] }
                    elseif ($line -eq 'D') { $probe.Data = $true }
                    elseif ($line -eq 'C') { $probe.Codex = $true }
                }
            }
        }
    }
    $Cache[$Context] = $probe
    $probe
}

function Get-MarkerState($Probe) {
    if (-not $Probe.Marker) { return 'none' }
    $Probe.Marker.state
}

# Write-Marker: compare-and-write of a context's marker against the state it was read in
function Write-Marker($Ctx, $Probe, [string]$State, [int]$Epoch, [string]$ExpectController = '', [string]$TransferId = '') {
    if (-not $ExpectController) { $ExpectController = $Ctx.ControllerId }
    $expectState = Get-MarkerState $Probe
    $transfer = '-'
    if ($TransferId) { $transfer = $TransferId }
    $result = Invoke-Helper $Probe.Context $Ctx.Volume @('marker', $ExpectController, $expectState, $Ctx.ProjectId, $Ctx.ControllerId, "$Epoch", $transfer, $State)
    if ($result.Code -ne 0) {
        Stop-Refused "the marker on $($Probe.Context) changed or could not be written (expected $expectState): run devkit-switch status"
    }
    $Probe.Marker = [pscustomobject]@{ projectId = $Ctx.ProjectId; controllerId = $Ctx.ControllerId; epoch = $Epoch; transferId = $(if ($TransferId) { $TransferId } else { $null }); state = $State }
}

# ----- CHECKS -----------------------------------------------------------------

function Get-MaxEpoch($Ctx) {
    $max = 0
    if ($Ctx.Journal) { $max = [int]$Ctx.Journal.epoch }
    foreach ($probe in $Ctx.Cache.Values) {
        if ($probe.Marker -and [int]$probe.Marker.epoch -gt $max) { $max = [int]$probe.Marker.epoch }
    }
    $max
}

function Assert-NoForeignController($Ctx, [object[]]$Probes, [string]$Allowed = '') {
    foreach ($probe in $Probes) {
        $marker = $probe.Marker
        if ($marker -and $marker.controllerId -and $marker.controllerId -ne $Ctx.ControllerId -and $marker.controllerId -ne $Allowed) {
            Stop-Refused "the marker on $($probe.Context) belongs to another controller ($($marker.controllerId)): on a replaced PC, run devkit-switch adopt --take-over $($marker.controllerId) --context <live context>"
        }
    }
}

# Resolve-Member: the member a context name stands for; an alias of a member is refused
function Resolve-Member($Ctx, [string]$Name) {
    $member = @($Ctx.Journal.members | Where-Object { $_.context -eq $Name })
    if ($member.Count) { return $member[0] }
    $probe = Get-Probe $Ctx.Cache $Name $Ctx.Volume
    if ($probe.Reachable) {
        $alias = @($Ctx.Journal.members | Where-Object { $_.engineId -eq $probe.EngineId })
        if ($alias.Count) { Stop-Refused "$Name is an alias of member $($alias[0].context) (same Engine ID): name the member" }
    }
    $null
}

# Invoke-Invariants: invariants 3, 5 and 6 over every member and tombstone, before any mutation
function Invoke-Invariants($Ctx, [string]$Exempt = '') {
    $journal = $Ctx.Journal
    $probes = @()
    foreach ($member in @($journal.members)) {
        $probe = Get-Probe $Ctx.Cache $member.context $Ctx.Volume
        if (-not $probe.Reachable) {
            $Ctx.Lines.Add("member $($member.context) is unknown: its context is unreachable")
            continue
        }
        if ($probe.EngineId -ne $member.engineId -and $member.context -ne $Exempt) {
            Stop-Refused "member $($member.context) now reaches Engine ID $($probe.EngineId), enrolled as $($member.engineId): restore the context, or drop it with devkit-switch adopt --context <another member> --drop $($member.context)"
        }
        $probes += $probe
    }
    $tombstones = @()
    foreach ($tombstone in @($journal.tombstones)) {
        $probe = Get-Probe $Ctx.Cache $tombstone.context $Ctx.Volume
        if ($probe.Reachable -and $probe.EngineId -eq $tombstone.engineId -and $probe.Volume) { $tombstones += $probe }
    }
    Assert-NoForeignController $Ctx ($probes + $tombstones)
    foreach ($probe in $probes) {
        if ($probe.Context -ne $journal.live -and (Get-MarkerState $probe) -ceq 'live') {
            Write-Marker $Ctx $probe 'fenced' ([int]$probe.Marker.epoch)
            $Ctx.Lines.Add("fenced a stray live marker on $($probe.Context)")
        }
    }
    foreach ($probe in $tombstones) {
        if ((Get-MarkerState $probe) -cne 'fenced') {
            $epoch = 0
            if ($probe.Marker) { $epoch = [int]$probe.Marker.epoch }
            try {
                Write-Marker $Ctx $probe 'fenced' $epoch
                $Ctx.Lines.Add("fenced the dropped machine $($probe.Context)")
            } catch [DevkitRefusal] {
                # why: a readable marker that is not fenced may still say live; only an unreadable one is reported
                if ((Get-MarkerState $probe) -cne 'unreadable') { throw }
                $Ctx.Lines.Add("could not fence the dropped machine $($probe.Context): $($_.Exception.Message)")
            }
        }
    }
}

# Assert-Enrollable: a tombstone's engine is enrolled again only once its marker is fenced
function Assert-Enrollable($Ctx, [string]$Name) {
    $probe = Get-Probe $Ctx.Cache $Name $Ctx.Volume
    if (-not $probe.Reachable) { Stop-Refused "$Name is unreachable" }
    $tombstone = @($Ctx.Journal.tombstones | Where-Object { $_.engineId -eq $probe.EngineId })
    if ($tombstone.Count -and $probe.Volume -and (Get-MarkerState $probe) -cne 'fenced') {
        Stop-Refused "$Name is the dropped machine $($tombstone[0].context), whose marker is not fenced: make it reachable and run any devkit-switch mutating command first"
    }
}

# Get-InterruptedCommand: what to run after a journal left at an adopting, taking-over or dropped record; any
#   other kind sends to status
function Get-InterruptedCommand($Journal) {
    $command = "devkit-switch adopt --project $($Journal.project) --context $($Journal.live)"
    switch ($Journal.kind) {
        'adopting' { "run $command again" }
        'taking-over' { "run $command --take-over $($Journal.oldController) again" }
        'dropped' { "run $command --drop $(@($Journal.tombstones)[-1].context) again" }
        default { 'run devkit-switch status' }
    }
}

function Get-LastLine($Journal) {
    if (-not $Journal) { return 'no machine is live: no journal for this project on this PC' }
    if ($Journal.kind -ne 'live') { return "no machine is live: a command was interrupted, $(Get-InterruptedCommand $Journal)" }
    if ($Journal.transfer) { return "no machine is live: transfer $($Journal.transfer.id) pending, run devkit-switch resume" }
    "live: $($Journal.live) (epoch $($Journal.epoch))"
}

function New-State($Ctx, [string]$Kind, [string]$Live, [int]$Epoch, $Members, $Tombstones) {
    [pscustomobject]@{
        kind = $Kind; project = $Ctx.Project; projectId = $Ctx.ProjectId; volume = $Ctx.Volume
        controllerId = $Ctx.ControllerId; live = $Live; epoch = $Epoch
        members = @($Members); tombstones = @($Tombstones); transfer = $null
    }
}

function Get-JournalDir([string]$ProjectId) {
    Join-Path (Get-SwitchRoot) $ProjectId
}

# Write-LiveRecord: ends an adopting, taking-over or dropped record with its live record
function Write-LiveRecord($Ctx) {
    $live = $Ctx.Journal | Select-Object -Property * -ExcludeProperty dir, oldController, endedTransfer
    $live.kind = 'live'
    Write-JournalRecord $Ctx.Journal.dir $live
    $Ctx.Journal = Read-Journal $Ctx.Journal.dir
}

# Set-LiveMarker: marks a context live at the epoch, unless its marker already says so
function Set-LiveMarker($Ctx, $Probe, [int]$Epoch, [string]$TransferId = '') {
    $marker = $Probe.Marker
    if ($marker -and $marker.state -ceq 'live' -and $marker.controllerId -eq $Ctx.ControllerId -and [int]$marker.epoch -eq $Epoch) { return }
    $expect = ''
    if ($marker) { $expect = $marker.controllerId }
    Write-Marker $Ctx $Probe 'live' $Epoch $expect $TransferId
}

# ----- COMMANDS ---------------------------------------------------------------

function Invoke-Status($Ctx) {
    $journal = $Ctx.Journal
    $lines = $Ctx.Lines
    $names = Get-ContextNames
    if (-not $journal) {
        $lines.Add("no journal for project $($Ctx.Project) on this PC: run devkit-switch adopt --context <c> on the context holding the live copy")
    } else {
        $lines.Add("journal: $($journal.kind), live $($journal.live), epoch $($journal.epoch)")
        if ($journal.transfer) {
            $step = "next step $($journal.transfer.next)"
            if ($journal.transfer.failed) { $step = "copy-failed after $($journal.transfer.attempt) attempts" }
            $lines.Add("transfer $($journal.transfer.id) pending: $step; abort allowed: $(if ($journal.transfer.committed) { 'no' } else { 'yes' })")
            $lines.Add('way out: devkit-switch resume, or devkit-switch abort while it is allowed')
        }
        foreach ($member in @($journal.members)) {
            $probe = Get-Probe $Ctx.Cache $member.context $Ctx.Volume
            if (-not $probe.Reachable) {
                $lines.Add("member $($member.context): unknown (unreachable); if it is lost: devkit-switch adopt --context <another member> --drop $($member.context)")
            } elseif ($probe.EngineId -ne $member.engineId) {
                $lines.Add("member $($member.context): Engine-ID mismatch (enrolled $($member.engineId), now $($probe.EngineId)); way out: restore the context, or devkit-switch adopt --context <another member> --drop $($member.context)")
            } else {
                $lines.Add("member $($member.context): engine $($probe.EngineId)")
            }
        }
        foreach ($tombstone in @($journal.tombstones)) {
            $lines.Add("tombstone $($tombstone.context) (Engine ID $($tombstone.engineId)): never start it; run any devkit-switch mutating command once it is reachable")
        }
    }
    foreach ($name in $names) { Get-Probe $Ctx.Cache $name $Ctx.Volume | Out-Null }
    $max = Get-MaxEpoch $Ctx
    foreach ($name in $names) {
        $probe = Get-Probe $Ctx.Cache $name $Ctx.Volume
        if (-not $probe.Reachable) { $lines.Add("context ${name}: unreachable"); continue }
        if (-not $probe.Volume) { $lines.Add("context ${name}: no volume"); continue }
        $state = Get-MarkerState $probe
        $line = "context ${name}: marker $state"
        # why: removing the marker makes a copy read as live, so the repair is named only for the live machine
        if ($state -ceq 'unreadable' -and $journal -and $name -eq $journal.live) {
            $run = "docker --context $name run --rm -v $($Ctx.Volume):/workspace busybox"
            # why: -r removes a live.json that is a directory; plain -f on .devkit never removes the directory and its project id
            $line += "; repair: $run rm -rf /workspace/.devkit/live.json, or, when /workspace/.devkit is a file, $run rm -f /workspace/.devkit"
        }
        if ($probe.Marker -and $state -cne 'unreadable') {
            $line += " epoch $($probe.Marker.epoch)"
            if ($probe.Marker.controllerId -ne $Ctx.ControllerId) {
                $line += "; another controller ($($probe.Marker.controllerId)): devkit-switch adopt --take-over $($probe.Marker.controllerId) --context <c>"
            }
        }
        if ($state -ceq 'copy') { $line += "; a copy $($max - [int]$probe.Marker.epoch) epoch(s) old" }
        $lines.Add($line)
    }
}

# Complete-Adopt: marks the adopting record's context live, then records it live
function Complete-Adopt($Ctx) {
    $journal = $Ctx.Journal
    $target = Get-Probe $Ctx.Cache $journal.live $Ctx.Volume
    if (-not $target.Reachable) { Stop-Refused "context $($journal.live) is unreachable" }
    if ($target.ProjectId -ne $journal.projectId) { Stop-Refused "context $($journal.live) does not hold project id $($journal.projectId)" }
    Assert-NoForeignController $Ctx @($target)
    Set-LiveMarker $Ctx $target ([int]$journal.epoch)
    Write-LiveRecord $Ctx
    $Ctx.Lines.Add("adopted $($Ctx.Project) on $($journal.live) at epoch $($journal.epoch)")
}

function Invoke-Adopt($Ctx, [string]$Context) {
    # why: a re-run finishes an interrupted adopt from its adopting record
    if ($Ctx.Journal -and $Ctx.Journal.kind -eq 'adopting' -and $Ctx.Journal.live -eq $Context) { return Complete-Adopt $Ctx }
    if ($Ctx.Journal) { Stop-Refused "a journal exists for project $($Ctx.Project): adopt is for a project with none" }
    $names = Get-ContextNames
    $holders = @()
    foreach ($name in $names) {
        $probe = Get-Probe $Ctx.Cache $name $Ctx.Volume
        if (-not $probe.Reachable) { Stop-Refused "context $name is unreachable: every listed context must be reachable" }
        if ($probe.Volume) { $holders += $probe }
    }
    $target = $Ctx.Cache[$Context]
    if (-not $target) { Stop-Refused "context $Context is not listed by docker context ls" }
    if (-not $target.Volume) { Stop-Refused "context $Context holds no volume $($Ctx.Volume)" }
    $others = @($holders | Where-Object { $_.EngineId -ne $target.EngineId })
    if ($others.Count) { Stop-Refused "$Context is not the single candidate: $(@($others | ForEach-Object Context) -join ', ') also hold $($Ctx.Volume)" }
    Assert-NoForeignController $Ctx $holders
    $projectId = $target.ProjectId
    if (-not $projectId) { $projectId = [guid]::NewGuid().ToString() }
    if ($target.Marker -and $target.Marker.projectId -and $target.Marker.projectId -ne $projectId) {
        Stop-Refused "the marker on $Context carries project id $($target.Marker.projectId), the volume $projectId"
    }
    if (Read-Journal (Get-JournalDir $projectId)) { Stop-Refused "a journal exists for project id $projectId" }
    $Ctx.ProjectId = $projectId
    $written = Invoke-Helper $Context $Ctx.Volume @('project-id', $projectId)
    if ($written.Code -ne 0) { Stop-Refused "the volume on $Context holds a different project id: $($written.Out -join ' ')" }
    $target.ProjectId = $projectId
    $epoch = (Get-MaxEpoch $Ctx) + 1
    $member = [pscustomobject]@{ context = $Context; engineId = $target.EngineId }
    Write-JournalRecord (Get-JournalDir $projectId) (New-State $Ctx 'adopting' $Context $epoch @($member) @())
    $Ctx.Journal = Read-Journal (Get-JournalDir $projectId)
    Complete-Adopt $Ctx
}

# Complete-TakeOver: fences the taking-over record's other members, marks its context live under this
#   controller, then records it live
function Complete-TakeOver($Ctx) {
    $journal = $Ctx.Journal
    $probes = @($journal.members | ForEach-Object { Get-Probe $Ctx.Cache $_.context $Ctx.Volume })
    foreach ($probe in $probes) {
        if (-not $probe.Reachable) { Stop-Refused "context $($probe.Context) is unreachable: every member must be reachable" }
    }
    Assert-NoForeignController $Ctx $probes $journal.oldController
    foreach ($probe in $probes) {
        if ($probe.Context -eq $journal.live) { continue }
        if ((Get-MarkerState $probe) -ceq 'fenced' -and $probe.Marker.controllerId -eq $Ctx.ControllerId) { continue }
        Write-Marker $Ctx $probe 'fenced' ([int]$probe.Marker.epoch) $probe.Marker.controllerId
        $Ctx.Lines.Add("fenced $($probe.Context)")
    }
    Set-LiveMarker $Ctx (Get-Probe $Ctx.Cache $journal.live $Ctx.Volume) ([int]$journal.epoch)
    $Ctx.Lines.Add("took over $($Ctx.Project) from controller $($journal.oldController); members: $(@($journal.members | ForEach-Object context) -join ', ')")
    $Ctx.Lines.Add('contexts unknown to this PC are not checked')
    Write-LiveRecord $Ctx
}

function Invoke-TakeOver($Ctx, [string]$Context, [string]$OldId) {
    # why: a re-run finishes an interrupted take-over from its taking-over record
    $journal = $Ctx.Journal
    if ($journal -and $journal.kind -eq 'taking-over' -and $journal.live -eq $Context -and $journal.oldController -eq $OldId) { return Complete-TakeOver $Ctx }
    # why: an adopt that never recorded live, refused on another controller's marker, is replaced by the take-over
    if ($Ctx.Journal -and $Ctx.Journal.kind -ne 'adopting') { Stop-Refused "a journal exists for project $($Ctx.Project): --take-over is for a PC with none" }
    $names = Get-ContextNames
    foreach ($name in $names) {
        $probe = Get-Probe $Ctx.Cache $name $Ctx.Volume
        if (-not $probe.Reachable) { Stop-Refused "context $name is unreachable: every listed context must be reachable" }
    }
    $target = $Ctx.Cache[$Context]
    if (-not $target) { Stop-Refused "context $Context is not listed by docker context ls" }
    if (-not $target.Marker -or $target.Marker.controllerId -ne $OldId) { Stop-Refused "the marker on $Context does not carry controller id $OldId" }
    $holders = @($Ctx.Cache.Values | Where-Object { $_.Volume -and $_.ProjectId -and $_.ProjectId -eq $target.ProjectId })
    $state = Get-MarkerState $target
    $live = @($holders | Where-Object { (Get-MarkerState $_) -ceq 'live' -and $_.Context -ne $Context })
    if (-not ($state -ceq 'live' -or ($state -ceq 'fenced' -and -not $live.Count))) {
        Stop-Refused "the marker on $Context is ${state}: --take-over needs it live, or fenced with no live marker anywhere"
    }
    Assert-NoForeignController $Ctx $holders $OldId
    $Ctx.ProjectId = $target.ProjectId
    $current = (Invoke-Docker @('context', 'show')).Out | Select-Object -First 1
    $members = @()
    foreach ($engine in @($holders | Group-Object EngineId)) {
        $pick = @($engine.Group | Where-Object Context -eq $Context)
        if (-not $pick.Count) { $pick = @($engine.Group | Where-Object Context -eq $current) }
        if (-not $pick.Count) { $pick = @($engine.Group | Sort-Object Context) }
        $members += $pick[0]
        foreach ($skipped in @($engine.Group | Where-Object Context -ne $pick[0].Context)) {
            $Ctx.Lines.Add("skipped $($skipped.Context): an alias of $($pick[0].Context)")
        }
    }
    $epoch = (Get-MaxEpoch $Ctx) + 1
    $records = @($members | ForEach-Object { [pscustomobject]@{ context = $_.Context; engineId = $_.EngineId } })
    $record = New-State $Ctx 'taking-over' $Context $epoch $records @()
    $record | Add-Member -NotePropertyName oldController -NotePropertyValue $OldId
    Write-JournalRecord (Get-JournalDir $Ctx.ProjectId) $record
    $Ctx.Journal = Read-Journal (Get-JournalDir $Ctx.ProjectId)
    Complete-TakeOver $Ctx
}

function Invoke-Drop($Ctx, [string]$Context, [string]$Drop) {
    $journal = $Ctx.Journal
    if (-not $journal) { Stop-Refused "no journal for project $($Ctx.Project): --drop needs one" }
    # why: a re-run finishes an interrupted drop, whose record already made the member a tombstone
    $resuming = $journal.kind -eq 'dropped' -and $journal.live -eq $Context -and $Drop -eq @($journal.tombstones)[-1].context
    $dropped = @($journal.tombstones)[-1]
    if (-not $resuming) { $dropped = Resolve-Member $Ctx $Drop }
    if (-not $dropped) { Stop-Refused "$Drop is not a member" }
    Invoke-Invariants $Ctx $Drop
    $member = Resolve-Member $Ctx $Context
    if (-not $member -or $Context -eq $Drop) { Stop-Refused "$Context is not a member that can stay live" }
    $probe = Get-Probe $Ctx.Cache $Context $Ctx.Volume
    if (-not $probe.Reachable) { Stop-Refused "$Context is unreachable" }
    if ($probe.ProjectId -ne $Ctx.ProjectId) { Stop-Refused "$Context does not hold project id $($Ctx.ProjectId)" }
    $state = Get-MarkerState $probe
    if ($state -ceq 'receiving') { Stop-Refused "$Context is receiving a transfer: its copy is partial" }
    $age = $null
    if ($state -ceq 'copy' -or $state -ceq 'fenced') { $age = (Get-MaxEpoch $Ctx) - [int]$probe.Marker.epoch }
    $epoch = [int]$journal.epoch
    if (-not $resuming) {
        $epoch = (Get-MaxEpoch $Ctx) + 1
        $members = @($journal.members | Where-Object { $_.context -ne $dropped.context })
        $tombstones = @($journal.tombstones) + @($dropped)
        $record = New-State $Ctx 'dropped' $Context $epoch $members $tombstones
        $record | Add-Member -NotePropertyName endedTransfer -NotePropertyValue $(if ($journal.transfer) { $journal.transfer.id } else { $null })
        Write-JournalRecord $journal.dir $record
        $Ctx.Journal = Read-Journal $journal.dir
        # why: the record changed which member is live and made the dropped one a tombstone; fence under it
        #   before $Context turns live
        Invoke-Invariants $Ctx $Drop
    }
    Set-LiveMarker $Ctx $probe $epoch
    Write-LiveRecord $Ctx
    $Ctx.Lines.Add("dropped $($dropped.context); $Context is live at epoch $epoch")
    if ($null -ne $age) { $Ctx.Lines.Add("${Context}'s copy is $age epoch(s) old") }
    $Ctx.Lines.Add("later work on $($dropped.context) is abandoned")
    $Ctx.Lines.Add("never start $($dropped.context); when it is reachable again, run any devkit-switch mutating command first")
}

# ----- TRANSFER ---------------------------------------------------------------

# why: no embedded quote, as with the volume helper; bash, since the transfer helper and the idle check are bash
$script:BashBoot = 'echo $0 | base64 -d > /tmp/devkit-helper; bash /tmp/devkit-helper $@'
$script:Awake = [uint32]2147483649
$script:AwakeClear = [uint32]2147483648

# Stop-Step: ends the command at a step the user fixes before resume; the line is printed as given
function Stop-Step([string]$Line) {
    throw [DevkitStopped]::new($Line)
}

# Invoke-Seam: a test's crash point; production never sets the variable
function Invoke-Seam([string]$Point) {
    if ($env:_DEVKIT_SWITCH_CRASH -eq $Point) { throw "crash seam $Point" }
}

function Get-EncodedScript([string]$Name) {
    $text = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot $Name)) -replace "`r`n", "`n"
    [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text))
}

# Get-TransferRun: the docker arguments of a transfer helper run with the volume mounted
function Get-TransferRun([string]$Context, [string]$Volume, [string]$Transfer, [bool]$ReadOnly, [string]$Op, [bool]$Stdin = $false) {
    $mount = "${Volume}:/workspace"
    if ($ReadOnly) { $mount += ':ro' }
    # why: the tar stream on stdout would otherwise be copied into the daemon's json-file log, filling its disk
    $argv = @('--context', $Context, 'run', '--rm', '--log-driver', 'none')
    if ($Stdin) { $argv += '-i' }
    $argv + @('--label', "devkit.transfer=$Transfer", '-v', $mount, (Get-DevkitRunnerImage $Context), 'bash', '-c', $script:BashBoot, (Get-EncodedScript 'transfer-helper'), $Op)
}

# ConvertTo-CommandLine: one process command line from arguments that hold no double quote
function ConvertTo-CommandLine([string[]]$Argv) {
    ($Argv | ForEach-Object {
        if ($_ -match '"') { throw "an argument holds a double quote: $_" }
        if ($_ -eq '' -or $_ -match '\s') { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' } else { $_ }
    }) -join ' '
}

function Start-Docker([string[]]$Argv, [bool]$Stdin) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = 'docker'
    $info.Arguments = ConvertTo-CommandLine $Argv
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = $Stdin
    [System.Diagnostics.Process]::Start($info)
}

# Invoke-Relay: tar from the source's read-only helper into the target's, relayed as bytes
#   through this PC; true when both ends exit 0
function Invoke-Relay($Ctx, $Transfer) {
    # why: Windows PowerShell 5.1 writes a UTF-8 BOM into a child's stdin when the console's input
    #   code page is 65001; a BOM-less encoding, set before the processes start, writes none
    try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
    $send = Start-Docker (Get-TransferRun $Transfer.from $Ctx.Volume $Transfer.id $true 'send') $false
    $receive = Start-Docker (Get-TransferRun $Transfer.to $Ctx.Volume $Transfer.id $false 'receive' $true) $true
    $sendErr = $send.StandardError.ReadToEndAsync()
    $receiveErr = $receive.StandardError.ReadToEndAsync()
    $receiveOut = $receive.StandardOutput.ReadToEndAsync()
    try {
        # why: the byte streams, never PowerShell's pipeline, which buffers a native stream as strings
        $send.StandardOutput.BaseStream.CopyTo($receive.StandardInput.BaseStream)
    } catch {
        $Ctx.Lines.Add("copy relay: $($_.Exception.Message)")
        # why: a sender blocked on a full pipe never exits: stop it, then read what is left to its end
        try { $send.Kill() } catch { }
        # why: the killed sender's pipe may break mid-read; its failure is reported by its exit code below
        try { $send.StandardOutput.BaseStream.CopyTo([System.IO.Stream]::Null) } catch [System.IO.IOException] { }
    } finally {
        # why: closing a pipe whose reader died throws; the receiver is gone and the CopyTo path reports its failure
        try { $receive.StandardInput.Close() } catch [System.IO.IOException] { }
    }
    $send.WaitForExit()
    $receive.WaitForExit()
    $ok = $send.ExitCode -eq 0 -and $receive.ExitCode -eq 0
    if (-not $ok) {
        foreach ($text in @($sendErr.Result, $receiveErr.Result, $receiveOut.Result)) {
            @($text -split "`n" | Where-Object { $_.Trim() } | Select-Object -Last 3) | ForEach-Object { $Ctx.Lines.Add("copy: $_") }
        }
    }
    $ok
}

function Get-Manifest($Ctx, $Transfer, [string]$Context, [bool]$ReadOnly) {
    $result = Invoke-Docker (Get-TransferRun $Context $Ctx.Volume $Transfer.id $ReadOnly 'manifest')
    if ($result.Code -ne 0 -or -not $result.Out.Count) { return $null }
    $result.Out[-1].Trim()
}

# Get-ProjectContainer: the project container's id and whether it runs, or $null
function Get-ProjectContainer($Ctx, [string]$Context) {
    $result = Invoke-Docker @('--context', $Context, 'ps', '-a', '--filter', "label=devkit.project=$($Ctx.Project)", '--format', '{{.ID}} {{.State}}')
    if ($result.Code -ne 0) { Stop-Refused "context $Context is unreachable" }
    $line = @($result.Out | Where-Object { $_ -match '\S' } | Select-Object -First 1)
    if (-not $line.Count) { return $null }
    $parts = $line[0].Trim() -split ' '
    [pscustomobject]@{ Id = $parts[0]; Running = ($parts[1] -eq 'running') }
}

# Get-StartedAt: the project container's last start time, the evidence that it was not restarted
function Get-StartedAt($Ctx, [string]$Context) {
    $container = Get-ProjectContainer $Ctx $Context
    if (-not $container) { return '' }
    $result = Invoke-Docker @('--context', $Context, 'inspect', '--format', '{{.State.StartedAt}} {{.State.Running}}', $container.Id)
    if ($result.Code -ne 0) { Stop-Refused "context $Context is unreachable" }
    ($result.Out -join ' ').Trim()
}

# Test-Restarted: true, sending the transfer back to the stop row, when the source was started
#   since the stop row recorded its start time
function Test-Restarted($Ctx, $Transfer) {
    $container = Get-ProjectContainer $Ctx $Transfer.from
    if ((Get-StartedAt $Ctx $Transfer.from) -eq $Transfer.startedAt -and -not ($container -and $container.Running)) { return $false }
    $Ctx.Lines.Add("$($Transfer.from) was restarted during the transfer: copying again")
    Write-Transfer $Ctx @{ next = 'stop'; attempt = [int]$Transfer.attempt + 1 }
    $true
}

# Assert-Idle: the source's idle check (no session working), refusing the transfer when busy
function Assert-Idle($Ctx, [string]$Context) {
    $container = Get-ProjectContainer $Ctx $Context
    if (-not $container -or -not $container.Running) { return }
    $result = Invoke-Docker @('--context', $Context, 'exec', $container.Id, 'bash', '-c', $script:BashBoot, (Get-EncodedScript 'idle-check'))
    $lines = @($result.Out | Where-Object { $_ -match '\S' })
    # why: fail closed: only a lone "idle" with exit 0 counts as idle, so a check that broke or printed nothing refuses
    if ($result.Code -eq 0 -and $lines.Count -eq 1 -and $lines[0].Trim() -eq 'idle') { return }
    $busy = @($lines | Where-Object { $_ -match '^busy: ' } | ForEach-Object { $_.Substring(6) })
    if ($result.Code -eq 1 -and $busy.Count -and $busy.Count -eq $lines.Count) {
        throw [DevkitBusy]::new("$Context is not idle: $($busy -join '; '); finish or close those sessions, then run the command again")
    }
    $errors = @($lines | Where-Object { $_ -match '^error: ' } | ForEach-Object { $_.Substring(7) })
    if (-not $errors.Count) { $errors = @("the idle check gave no verdict (exit $($result.Code))") }
    throw [DevkitBusy]::new("could not check whether $Context is idle: $($errors -join '; ')")
}

# Remove-Helpers: removes the transfer's leftover helper containers on the context
function Remove-Helpers([string]$Context, [string]$Transfer) {
    $result = Invoke-Docker @('--context', $Context, 'ps', '-a', '-q', '--filter', "label=devkit.transfer=$Transfer")
    if ($result.Code -ne 0) { Stop-Refused "context $Context is unreachable" }
    foreach ($id in @($result.Out | Where-Object { $_ -match '\S' })) {
        Invoke-Docker @('--context', $Context, 'rm', '-f', $id.Trim()) | Out-Null
    }
}

# Invoke-Quiescence: before rows 3, 4 and 7: the helpers swept, the target stopped, no other
#   running container mounting either volume
function Invoke-Quiescence($Ctx, $Transfer) {
    foreach ($context in @($Transfer.from, $Transfer.to)) { Remove-Helpers $context $Transfer.id }
    $stopped = Invoke-DevkitStop -Project $Ctx.Project -Context $Transfer.to
    if ($stopped.Outcome -eq 'refused') { Stop-Refused ($stopped.Lines[-1] -replace '^refused: ', '') }
    foreach ($context in @($Transfer.from, $Transfer.to)) {
        $result = Invoke-Docker @('--context', $context, 'ps', '-q', '--filter', "volume=$($Ctx.Volume)")
        if ($result.Code -ne 0) { Stop-Refused "context $context is unreachable" }
        $ids = @($result.Out | Where-Object { $_ -match '\S' })
        if ($ids.Count) { Stop-Refused "container $($ids[0].Trim()) mounts $($Ctx.Volume) on ${context}: stop it, then run devkit-switch resume" }
    }
}

# Get-LocalTime: the PC's UTC time, the clock both of Assert-Clock's remote readings are placed on
function Get-LocalTime { [DateTime]::UtcNow }

# Get-Midpoint: the local time halfway between a call's start and now
function Get-Midpoint([DateTime]$Start) {
    $Start.AddTicks([long](((Get-LocalTime) - $Start).Ticks / 2))
}

# Assert-Clock: the target's clock within 5 s of GitHub's HTTP Date (A3)
# Notes: each remote time is compared with the local midpoint of its own call, so neither call's
#   latency counts as offset; the error is half of each round trip plus the Date header's 1 s truncation.
function Assert-Clock([string]$Context) {
    $start = Get-LocalTime
    $info = Invoke-Docker @('--context', $Context, 'info', '--format', '{{.SystemTime}}|{{.OperatingSystem}}')
    $engineMid = Get-Midpoint $start
    if ($info.Code -ne 0 -or -not $info.Out.Count) { Stop-Refused "context $Context is unreachable" }
    $time, $os = $info.Out[0].Trim() -split '\|', 2
    try {
        $start = Get-LocalTime
        # why: the API root's Date comes from a CDN cache up to 60 s old; rate_limit is never cached and costs no rate limit
        $response = Invoke-WebRequest -Uri 'https://api.github.com/rate_limit' -UseBasicParsing -TimeoutSec 15
        $githubMid = Get-Midpoint $start
        $date = [string](@($response.Headers['Date'])[0])
        $github = [DateTime]::ParseExact($date, 'r', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal)
        # why: a cache serves a stored response with its original Date, and Age is the seconds it was stored (RFC 9111 5.1)
        $age = 0
        if ($response.Headers.ContainsKey('Age')) { [void][int]::TryParse([string](@($response.Headers['Age'])[0]), [ref]$age) }
        $github = $github.AddSeconds([Math]::Max($age, 0))
    } catch {
        Stop-Refused "could not read GitHub's time to check the clock of ${Context}: $($_.Exception.Message)"
    }
    # why: Docker reports nanoseconds, more digits than .NET parses
    $engine = [DateTimeOffset]::Parse(($time -replace '\.\d+', ''), [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
    $offset = [int][Math]::Round([Math]::Abs((($engine - $engineMid) - ($github - $githubMid)).TotalSeconds))
    if ($offset -gt 5) {
        $message = "the clock of $Context is $offset s off GitHub's, more than 5 s"
        if ($os -eq 'Docker Desktop') { $message += ': quit Docker Desktop, run wsl --shutdown, start Docker Desktop, rerun' }
        Stop-Refused $message
    }
}

# Assert-TargetRule: the target volume is absent, empty, holds the project id, or has a marker
#   carrying it; a copy is replaced only when asked
function Assert-TargetRule($Ctx, $Probe, [bool]$Overwrite) {
    if (-not $Probe.Volume) { return }
    $name = "volume $($Ctx.Volume) on $($Probe.Context)"
    $marker = $Probe.Marker
    if ($Probe.ReadFailed -or ($marker -and $marker.state -ceq 'unreadable')) { Stop-Refused "$name cannot be read" }
    foreach ($id in @($Probe.ProjectId, $(if ($marker) { $marker.projectId }))) {
        if ($id -and $id -ne $Ctx.ProjectId) { Stop-Refused "$name holds another project (id $id)" }
    }
    if (-not $Probe.ProjectId -and -not $marker -and $Probe.Data) { Stop-Refused "$name holds data with no project id and no live-copy marker" }
    if ($marker -and $marker.state -ceq 'copy' -and -not $Overwrite) {
        Stop-Refused "$($Probe.Context) holds a copy of $($Ctx.Project): pass --overwrite-copy to replace it"
    }
}

# Write-Transfer: the next record of the pending transfer, with the fields changed
function Write-Transfer($Ctx, [hashtable]$Changes, [hashtable]$State = @{}) {
    $next = $Ctx.Journal | Select-Object -Property * -ExcludeProperty dir
    $transfer = $next.transfer | Select-Object -Property *
    foreach ($key in $Changes.Keys) { $transfer | Add-Member -NotePropertyName $key -NotePropertyValue $Changes[$key] -Force }
    $next.transfer = $transfer
    foreach ($key in $State.Keys) { $next.$key = $State[$key] }
    Write-JournalRecord $Ctx.Journal.dir $next
    $Ctx.Journal = Read-Journal $Ctx.Journal.dir
}

# Write-Ended: the transfer's final record: no transfer, the context live at the epoch
function Write-Ended($Ctx, [string]$Live, [int]$Epoch) {
    $next = $Ctx.Journal | Select-Object -Property * -ExcludeProperty dir
    $next.transfer = $null
    $next.live = $Live
    $next.epoch = $Epoch
    Write-JournalRecord $Ctx.Journal.dir $next
    $Ctx.Journal = Read-Journal $Ctx.Journal.dir
}

# Get-FreshProbe: the context's probe read again, past the command's cache
function Get-FreshProbe($Ctx, [string]$Context) {
    $Ctx.Cache.Remove($Context)
    Get-Probe $Ctx.Cache $Context $Ctx.Volume
}

# Set-Fence: the source's marker fenced{T}, unless it already is
function Set-Fence($Ctx, $Transfer) {
    if ($Transfer.kind -ne 'switch') { return }
    $probe = Get-Probe $Ctx.Cache $Transfer.from $Ctx.Volume
    if (-not $probe.Reachable) { Stop-Refused "context $($Transfer.from) is unreachable" }
    $marker = $probe.Marker
    if ($marker -and $marker.state -ceq 'fenced' -and $marker.transferId -eq $Transfer.id) { return }
    Write-Marker $Ctx $probe 'fenced' ([int]$Ctx.Journal.epoch) '' $Transfer.id
}

# Invoke-StepUp: the host's up on a context of the transfer; a refusal or a changed definition stops the step
function Invoke-StepUp($Ctx, [string]$Step, [string]$Context) {
    $up = Invoke-DevkitUp -Project $Ctx.Project -Context $Context
    foreach ($line in $up.Lines) { if ($line -notmatch '^refused: ') { $Ctx.Lines.Add($line) } }
    if ($up.Outcome -eq 'refused') {
        $cause = (@($up.Lines | Where-Object { $_ -match '^refused: ' })[-1]) -replace '^refused: ', ''
        Stop-Step "$Step stopped on ${Context}: $cause; fix it, then run devkit-switch resume"
    }
    if ($up.Outcome -eq 'definition-changed') {
        Stop-Step "$Step stopped on ${Context}: definition changed; run devkit rebuild --project $($Ctx.Project) --context $Context, then devkit-switch resume"
    }
}

# Invoke-Attempt: a failed copy or a manifest mismatch: the next attempt, or copy-failed after the third
function Invoke-Attempt($Ctx, $Transfer, [string]$Why) {
    $Ctx.Lines.Add("attempt $($Transfer.attempt): $Why")
    if ([int]$Transfer.attempt -ge 3 -and -not $Transfer.extra) {
        Write-Transfer $Ctx @{ failed = $true }
        Stop-Refused "the copy to $($Transfer.to) failed $($Transfer.attempt) times: run devkit-switch resume for one more attempt, or devkit-switch abort"
    }
    if ($Transfer.extra) {
        Write-Transfer $Ctx @{ failed = $true; extra = $false }
        Stop-Refused "the copy to $($Transfer.to) failed $($Transfer.attempt) times: run devkit-switch resume for one more attempt, or devkit-switch abort"
    }
    Write-Transfer $Ctx @{ next = 'copy'; attempt = [int]$Transfer.attempt + 1 }
}

# Invoke-Rollback: row R: the source live again at its epoch, the target fenced only when this
#   transfer reached it, the source brought up, then the record live{A,e}
function Invoke-Rollback($Ctx, $Transfer) {
    Invoke-Seam 'rollback:before'
    $source = Get-Probe $Ctx.Cache $Transfer.from $Ctx.Volume
    if (-not $source.Reachable) { Stop-Refused "context $($Transfer.from) is unreachable: row R resumes once it is back" }
    Set-LiveMarker $Ctx $source ([int]$Ctx.Journal.epoch)
    if ($Transfer.copied -and (Invoke-Docker @('--context', $Transfer.to, 'volume', 'inspect', $Ctx.Volume)).Code -eq 0) {
        $target = Get-FreshProbe $Ctx $Transfer.to
        if ($target.Marker -and $target.Marker.transferId -eq $Transfer.id -and $target.Marker.state -cne 'fenced') {
            Write-Marker $Ctx $target 'fenced' ([int]$target.Marker.epoch) '' $Transfer.id
        }
        Remove-Helpers $Transfer.to $Transfer.id
    }
    Invoke-StepUp $Ctx 'row R' $Transfer.from
    Remove-Helpers $Transfer.from $Transfer.id
    Invoke-Seam 'rollback:after'
    Write-Ended $Ctx $Transfer.from ([int]$Ctx.Journal.epoch)
}

# Invoke-Row: runs the pending transfer's next row, between its crash seams; false when the transfer ended
function Invoke-Row($Ctx) {
    $t = $Ctx.Journal.transfer
    if (-not $t) { return $false }
    if ($t.next -eq 'rollback') {
        Invoke-Rollback $Ctx $t
        $Ctx.Lines.Add("transfer $($t.id) rolled back: $($t.from) is live")
        return $false
    }
    $row = $t.next
    Invoke-Seam "${row}:before"
    switch ($row) {
        'fence' {
            Assert-Idle $Ctx $t.from
            Set-Fence $Ctx $t
            Invoke-Seam "${row}:after"
            Write-Transfer $Ctx @{ next = 'stop' }
        }
        'stop' {
            Set-Fence $Ctx $t
            Assert-Idle $Ctx $t.from
            $stopped = Invoke-DevkitStop -Project $Ctx.Project -Context $t.from
            if ($stopped.Outcome -eq 'refused') { Stop-Refused ($stopped.Lines[-1] -replace '^refused: ', '') }
            $startedAt = Get-StartedAt $Ctx $t.from
            $codex = [bool](Get-FreshProbe $Ctx $t.from).Codex
            Invoke-Seam "${row}:after"
            Write-Transfer $Ctx @{ next = 'copy'; startedAt = $startedAt; codex = $codex; copied = $true }
        }
        'copy' {
            Set-Fence $Ctx $t
            Invoke-Quiescence $Ctx $t
            $target = Get-FreshProbe $Ctx $t.to
            if (-not $target.Reachable) { Stop-Refused "context $($t.to) is unreachable" }
            Assert-TargetRule $Ctx $target ([bool]$t.overwrite)
            $expect = 'none'
            if ($target.Marker) { $expect = $target.Marker.state }
            $expectController = $Ctx.ControllerId
            if ($target.Marker) { $expectController = $target.Marker.controllerId }
            $prepared = Invoke-Helper $t.to $Ctx.Volume @('prepare', $expectController, $expect, $Ctx.ProjectId, $Ctx.ControllerId, "$($Ctx.Journal.epoch)", $t.id, 'receiving')
            if ($prepared.Code -ne 0) { Stop-Refused "the marker on $($t.to) changed or could not be written (expected $expect): run devkit-switch status" }
            Invoke-Seam 'copy:prepared'
            if (-not (Invoke-Relay $Ctx $t)) { Invoke-Attempt $Ctx $t 'the copy failed'; return $true }
            Invoke-Seam "${row}:after"
            Write-Transfer $Ctx @{ next = 'verify' }
        }
        'verify' {
            Set-Fence $Ctx $t
            if (Test-Restarted $Ctx $t) { return $true }
            Invoke-Quiescence $Ctx $t
            $source = Get-Manifest $Ctx $t $t.from $true
            $target = Get-Manifest $Ctx $t $t.to $false
            if (-not $source -or $source -ne $target) { Invoke-Attempt $Ctx $t "the manifests differ ($source / $target)"; return $true }
            $Ctx.Lines.Add("manifests equal: $source")
            Invoke-Seam "${row}:after"
            Write-Transfer $Ctx @{ next = 'stage' }
        }
        'stage' {
            Set-Fence $Ctx $t
            $target = Get-FreshProbe $Ctx $t.to
            if ($t.kind -eq 'copy') {
                if ((Get-MarkerState $target) -cne 'copy') { Write-Marker $Ctx $target 'copy' ([int]$Ctx.Journal.epoch) '' $t.id }
                Invoke-Seam "${row}:after"
                Write-Transfer $Ctx @{ next = 'restart'; committed = $true }
            } else {
                # why: edits made on a source restarted since the stop row would not reach the target
                if (Test-Restarted $Ctx $t) { return $true }
                if ((Get-MarkerState $target) -cne 'staged') { Write-Marker $Ctx $target 'staged' ([int]$Ctx.Journal.epoch) '' $t.id }
                Invoke-Seam "${row}:after"
                # why: the commit record, the point of no return: B's epoch is fixed here, and B becomes
                #   the journal's live member, so no later invariant check fences its marker
                Write-Transfer $Ctx @{ next = 'commit'; committed = $true } @{ live = $t.to; epoch = (Get-MaxEpoch $Ctx) + 1 }
            }
        }
        'commit' {
            Invoke-Seam "${row}:after"
            Write-Transfer $Ctx @{ next = 'activate' }
        }
        'activate' {
            Set-Fence $Ctx $t
            Invoke-Quiescence $Ctx $t
            $target = Get-FreshProbe $Ctx $t.to
            if (-not $target.Reachable) { Stop-Refused "context $($t.to) is unreachable: run devkit-switch resume once it is back, or devkit-switch adopt --context $($t.from) --drop $($t.to)" }
            Set-LiveMarker $Ctx $target ([int]$Ctx.Journal.epoch) $t.id
            Invoke-Seam "${row}:after"
            Write-Transfer $Ctx @{ next = 'up' }
        }
        'up' {
            Set-Fence $Ctx $t
            Invoke-StepUp $Ctx 'row 8' $t.to
            foreach ($context in @($t.from, $t.to)) { Remove-Helpers $context $t.id }
            Invoke-Seam "${row}:after"
            Write-Ended $Ctx $t.to ([int]$Ctx.Journal.epoch)
            $Ctx.Lines.Add("switched $($Ctx.Project) to $($t.to)")
            if ($t.codex) {
                $Ctx.Lines.Add("codex sessions do not move: codex panes come back as plain shells on $($t.to); resume them with codex resume on $($t.from) after switching back")
            }
            # why: the attach link names the live machine's context, so VS Code reaches it whatever context is current
            $Ctx.Lines.Add("VS Code: code --folder-uri $(Get-DevkitAttachUri -Project $Ctx.Project -Context $t.to)")
            return $false
        }
        'restart' {
            Invoke-StepUp $Ctx 'copy' $t.from
            foreach ($context in @($t.from, $t.to)) { Remove-Helpers $context $t.id }
            Invoke-Seam "${row}:after"
            Write-Ended $Ctx $t.from ([int]$Ctx.Journal.epoch)
            $Ctx.Lines.Add("copied $($Ctx.Project) to $($t.to) (marker copy); $($t.from) stays live")
            return $false
        }
    }
    $true
}

# Invoke-Transfer: runs the pending transfer's rows to the end; a busy source in row 1 or 2
#   records the refusal and rolls back before the refusal is printed
function Invoke-Transfer($Ctx) {
    try {
        while (Invoke-Row $Ctx) { }
    } catch [DevkitBusy] {
        $t = $Ctx.Journal.transfer
        if ($t.next -notin @('fence', 'stop')) { throw }
        Write-Transfer $Ctx @{ next = 'rollback'; reason = 'refused' }
        Invoke-Rollback $Ctx $t
        throw
    }
}

# Assert-HostConfig: the host module's host-config check, its refusal raised as this module's own
function Assert-HostConfig([string]$Project, [string]$Context) {
    try { Assert-DevkitHostConfig -Project $Project -Context $Context | Out-Null }
    catch {
        # why: the host module's refusal is a class of its own, which this module's catch would take as an error
        if ($_.Exception.GetType().Name -ne 'DevkitRefusal') { throw }
        Stop-Refused $_.Exception.Message
    }
}

# Start-Transfer: preflight of switch and copy, then the pending record and its rows
function Start-Transfer($Ctx, [string]$Kind, [string]$To, [bool]$Overwrite) {
    $journal = $Ctx.Journal
    if (-not $journal) { Stop-Refused "no journal for project $($Ctx.Project): run devkit-switch adopt --context <c> first" }
    # why: judged before any Docker call, for every context the transfer may bring up: a switch's
    #   target (row 8) and source (row R), a copy's source (its restart)
    $upContexts = @($journal.live)
    if ($Kind -eq 'switch') { $upContexts = @($To, $journal.live) }
    foreach ($context in $upContexts) { Assert-HostConfig $Ctx.Project $context }
    Invoke-Invariants $Ctx
    if ($journal.kind -ne 'live') { Stop-Refused "a command was interrupted: $(Get-InterruptedCommand $journal)" }
    if ($Ctx.Journal.transfer) { Stop-Refused "transfer $($Ctx.Journal.transfer.id) is pending: run devkit-switch resume or abort" }
    if ($To -eq $journal.live) { Stop-Refused "$To is already live" }
    $member = Resolve-Member $Ctx $To
    Assert-Enrollable $Ctx $To
    $target = Get-Probe $Ctx.Cache $To $Ctx.Volume
    if (-not $target.Reachable) { Stop-Refused "context $To is unreachable" }
    Assert-NoForeignController $Ctx @($target)
    Assert-TargetRule $Ctx $target $Overwrite
    Assert-Clock $To
    $members = @($Ctx.Journal.members)
    if (-not $member) { $members += [pscustomobject]@{ context = $To; engineId = $target.EngineId } }
    $transfer = [pscustomobject]@{
        id = [guid]::NewGuid().ToString(); kind = $Kind; from = $journal.live; to = $To; next = 'fence'
        committed = $false; attempt = 1; startedAt = $null; copied = $false; failed = $false; extra = $false
        overwrite = $Overwrite; codex = $false; reason = $null
    }
    $next = $Ctx.Journal | Select-Object -Property * -ExcludeProperty dir
    $next.members = $members
    $next.transfer = $transfer
    Write-JournalRecord $Ctx.Journal.dir $next
    $Ctx.Journal = Read-Journal $Ctx.Journal.dir
    Invoke-Transfer $Ctx
}

function Invoke-Resume($Ctx) {
    $t = Assert-Pending $Ctx
    if ($t.next -ne 'rollback' -and -not $t.committed) { Assert-Clock $t.to }
    if ($t.failed) { Write-Transfer $Ctx @{ failed = $false; extra = $true; attempt = [int]$t.attempt + 1; next = 'copy' } }
    Invoke-Transfer $Ctx
}

function Invoke-Abort($Ctx) {
    $t = Assert-Pending $Ctx
    if ($t.next -ne 'rollback') {
        if ($t.committed) { Stop-Refused "transfer $($t.id) is committed: abort is no longer allowed, run devkit-switch resume" }
        Write-Transfer $Ctx @{ next = 'rollback'; reason = 'aborting' }
    }
    Invoke-Transfer $Ctx
}

function Assert-Pending($Ctx) {
    if (-not $Ctx.Journal) { Stop-Refused "no journal for project $($Ctx.Project): run devkit-switch adopt --context <c> first" }
    Invoke-Invariants $Ctx
    if (-not $Ctx.Journal.transfer) { Stop-Refused 'no transfer is pending' }
    $Ctx.Journal.transfer
}

# Invoke-RemoveCopy: removes the project container and volume on a context that holds only a copy
function Invoke-RemoveCopy($Ctx, [string]$Context) {
    if (-not $Ctx.Journal) { Stop-Refused "no journal for project $($Ctx.Project): run devkit-switch adopt --context <c> first" }
    Invoke-Invariants $Ctx
    $journal = $Ctx.Journal
    if ($Context -eq $journal.live) { Stop-Refused "$Context is the live member" }
    if ($journal.transfer -and $Context -in @($journal.transfer.from, $journal.transfer.to)) {
        Stop-Refused "$Context is in a pending transfer: run devkit-switch resume or abort first"
    }
    $probe = Get-Probe $Ctx.Cache $Context $Ctx.Volume
    if (-not $probe.Reachable) { Stop-Refused "context $Context is unreachable" }
    if ((Get-MarkerState $probe) -ceq 'live') { Stop-Refused "the marker on $Context says live" }
    $holders = @(Get-ContextNames | ForEach-Object { Get-Probe $Ctx.Cache $_ $Ctx.Volume } |
        Where-Object { $_.Reachable -and $_.EngineId -ne $probe.EngineId -and $_.ProjectId -eq $Ctx.ProjectId })
    if (-not $holders.Count) { Stop-Refused "$Context is the only holder of project id $($Ctx.ProjectId)" }
    $container = Get-ProjectContainer $Ctx $Context
    if ($container) {
        $removed = Invoke-Docker @('--context', $Context, 'rm', '-f', $container.Id)
        if ($removed.Code -ne 0) { Stop-Refused "could not remove the container of $($Ctx.Project) on $Context" }
    }
    if ($probe.Volume) {
        $removed = Invoke-Docker @('--context', $Context, 'volume', 'rm', $Ctx.Volume)
        if ($removed.Code -ne 0) { Stop-Refused "could not remove volume $($Ctx.Volume) on $Context" }
    }
    $Ctx.Lines.Add("removed $($Ctx.Project)'s container and volume on $Context")
}

function ConvertFrom-Argv([string[]]$Argv) {
    $options = @{}
    $command = $null
    for ($i = 0; $i -lt $Argv.Count; $i++) {
        $arg = $Argv[$i]
        if ($arg -eq '--overwrite-copy') {
            $options['overwrite-copy'] = $true
        } elseif ($arg -match '^--(project|context|take-over|drop|to)$') {
            if ($i + 1 -ge $Argv.Count) { Stop-Refused "$arg needs a value" }
            $options[$Matches[1]] = $Argv[++$i]
        } elseif (-not $command) {
            $command = $arg
        } else {
            Stop-Refused "unexpected argument $arg"
        }
    }
    [pscustomobject]@{ Command = $command; Options = $options }
}

# Invoke-DevkitSwitch: runs one command and returns its exit code and output lines
function Invoke-DevkitSwitch([string[]]$Argv) {
    $lines = New-Object System.Collections.Generic.List[string]
    $ctx = [pscustomobject]@{ Project = $null; Volume = $null; ProjectId = $null; ControllerId = $null; Journal = $null; Cache = @{}; Lines = $lines }
    $code = 0
    $lock = $null
    try {
        $parsed = ConvertFrom-Argv $Argv
        $options = $parsed.Options
        if (-not $options['project']) { Stop-Refused 'usage: devkit-switch <command> --project <name> [options]' }
        # why: project-init's name rule; the name becomes a lock path and a volume name
        if ($options['project'] -notmatch '^[a-zA-Z0-9-]{1,255}$') { Stop-Refused '--project takes letters, digits and hyphens only, at most 255' }
        $ctx.Project = $options['project']
        $ctx.Volume = "$($ctx.Project)-data"
        $ctx.ControllerId = Get-ControllerId -NoCreate:($parsed.Command -eq 'status')
        if ($parsed.Command -ne 'status') { $lock = Enter-SwitchLock $ctx.Project }
        $ctx.Journal = Find-Journal $ctx.Project
        if ($ctx.Journal) { $ctx.ProjectId = $ctx.Journal.projectId }
        switch ($parsed.Command) {
            'status' { Invoke-Status $ctx }
            'adopt' {
                if (-not $options['context']) { Stop-Refused 'adopt needs --context <c>' }
                if ($options['take-over']) { Invoke-TakeOver $ctx $options['context'] $options['take-over'] }
                elseif ($options['drop']) { Invoke-Drop $ctx $options['context'] $options['drop'] }
                else { Invoke-Adopt $ctx $options['context'] }
            }
            { $_ -in @('switch', 'copy', 'resume', 'abort') } {
                $command = $_
                if ($command -in @('switch', 'copy') -and -not $options['to']) { Stop-Refused "$command needs --to <c>" }
                # why: a transfer outlasts the PC's idle-sleep timeout; the flag is cleared on every exit path (D6)
                Invoke-ExecutionState $script:Awake
                try {
                    switch ($command) {
                        'resume' { Invoke-Resume $ctx }
                        'abort' { Invoke-Abort $ctx }
                        default { Start-Transfer $ctx $command $options['to'] ([bool]$options['overwrite-copy']) }
                    }
                } finally { Invoke-ExecutionState $script:AwakeClear }
            }
            'remove-copy' {
                if (-not $options['context']) { Stop-Refused 'remove-copy needs --context <c>' }
                Invoke-RemoveCopy $ctx $options['context']
            }
            default { Stop-Refused 'usage: devkit-switch status|adopt|switch|copy|resume|abort|remove-copy --project <name> [options]' }
        }
    } catch [DevkitStopped] {
        $lines.Add($_.Exception.Message)
        $code = 1
    } catch [DevkitRefusal] {
        $lines.Add("refused: $($_.Exception.Message)")
        $code = 1
    } catch {
        $lines.Add("error: $($_.Exception.Message)")
        $code = 2
    } finally {
        if ($lock) { $lock.Dispose() }
    }
    $lines.Add((Get-LastLine $ctx.Journal))
    [pscustomobject]@{ ExitCode = $code; Lines = @($lines) }
}

Export-ModuleMember -Function Invoke-DevkitSwitch
