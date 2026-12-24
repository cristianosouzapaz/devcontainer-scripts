# devkit: the saved entry of the host commands (up, rebuild, stop, status, ssh-entry). Like
# launcher.ps1 it is kept locally and never refreshed, so it only fetches the manifest from the
# stable channel, downloads the host module and the runner's Dockerfile it lists, and runs the
# module with this script's arguments.

# why: a folder of its own per run, so a second devkit run never clears or rewrites the files this
#   one is using, and runner/ holds exactly the manifest's files, which the content tag hashes
$tmp     = Join-Path -Path $env:TEMP -ChildPath "devkit-host-$([guid]::NewGuid().ToString('N'))"
$branch  = "stable"
$base    = "https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/$branch"
$noCache = @{ 'Cache-Control' = 'no-cache'; 'Pragma' = 'no-cache' }
# why: Windows PowerShell 5.1 draws a progress bar per download, which slows it and litters the console
$ProgressPreference = 'SilentlyContinue'

# Stop-Download: refuses in one line naming the file and why it could not be fetched, exit 2
function Stop-Download([string]$File, $Exception) {
    $why = $Exception.GetType().Name
    if ($Exception.Response -and $Exception.Response.StatusCode) { $why = "HTTP $([int]$Exception.Response.StatusCode)" }
    elseif ($Exception -is [System.Net.WebException]) { $why = "$($Exception.Status)" }
    elseif ($Exception.PSObject.Properties['HttpRequestError']) { $why = "$($Exception.HttpRequestError)" }
    Write-Host "refused: could not download $File from the stable channel (${why}): check the network and run devkit again"
    exit 2
}

try {
    try { $manifest = (Invoke-WebRequest "$base/launcher.manifest.json" -Headers $noCache -UseBasicParsing).Content | ConvertFrom-Json }
    catch { Stop-Download 'launcher.manifest.json' $_.Exception }

    foreach ($file in @($manifest.files | Where-Object { $_ -like 'host/*' -or $_ -like 'runner/*' })) {
        $dest = Join-Path -Path $tmp -ChildPath $file
        # why: the body is read into memory, then written, so the step that fails names the cause: the
        #   network, or the local folder, whatever exception type either one throws
        try { $body = (Invoke-WebRequest "$base/$file" -Headers $noCache -UseBasicParsing).RawContentStream.ToArray() }
        catch { Stop-Download $file $_.Exception }
        try {
            New-Item -ItemType Directory -Force -Path (Split-Path -Path $dest) -ErrorAction Stop | Out-Null
            [System.IO.File]::WriteAllBytes($dest, $body)
        }
        catch {
            Write-Host "refused: could not save $file in $env:TEMP ($($_.Exception.GetBaseException().GetType().Name)): free space there or make it writable, then run devkit again"
            exit 2
        }
    }

    $module = Join-Path -Path $tmp -ChildPath "host/DevkitHost.psm1"
    try { Import-Module $module -Force -ErrorAction Stop }
    catch {
        # why: one line, as every refusal; a module that does not parse fails with a multi-line, localized
        #   message that starts with the location, so the parser's own first error names the cause
        $errors = $null
        if (Test-Path -LiteralPath $module) { [System.Management.Automation.Language.Parser]::ParseFile($module, [ref]$null, [ref]$errors) | Out-Null }
        if ($errors) { $cause = "$($errors[0].Message)" }
        else {
            $err = $_.Exception
            if ($err.ErrorRecord -and $err.ErrorRecord.Exception) { $err = $err.ErrorRecord.Exception }
            $cause = @("$($err.GetBaseException().Message)" -split '\r?\n' | Where-Object { $_.Trim() })[0]
        }
        $cause = @("$cause" -split '\r?\n')[0].Trim().TrimEnd('.')
        Write-Host "refused: could not load the downloaded host module ($cause): run devkit again"
        exit 2
    }
    $result = Invoke-Devkit -Argv $args
    $result.Lines | ForEach-Object { Write-Host $_ }
    exit $result.ExitCode
}
finally {
    # ponytail: a killed run leaves its folder in %TEMP%; sweep stale devkit-host-* folders if that ever matters
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction Ignore
}
