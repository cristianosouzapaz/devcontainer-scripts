# devkit-switch: the saved entry of the machine switch. Like launcher.ps1 it is kept locally and
# never refreshed, so it only fetches the manifest from the stable channel, downloads the switch
# module, the host module and the runner files it lists, and runs the switch with this script's arguments.

$tmp     = "$env:TEMP\devkit-switch"
$branch  = "stable"
$base    = "https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/$branch"
$noCache = @{ 'Cache-Control' = 'no-cache'; 'Pragma' = 'no-cache' }

New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$manifest = (Invoke-WebRequest "$base/launcher.manifest.json" -Headers $noCache -UseBasicParsing).Content | ConvertFrom-Json

foreach ($file in @($manifest.files | Where-Object { $_ -like 'switch/*' -or $_ -like 'host/*' -or $_ -like 'runner/*' })) {
    $dest = Join-Path -Path $tmp -ChildPath $file
    New-Item -ItemType Directory -Force -Path (Split-Path -Path $dest) | Out-Null
    Invoke-WebRequest "$base/$file" -Headers $noCache -OutFile $dest -UseBasicParsing
}

Import-Module (Join-Path -Path $tmp -ChildPath "switch/DevkitSwitch.psm1") -Force
$result = Invoke-DevkitSwitch -Argv $args
$result.Lines | ForEach-Object { Write-Host $_ }
exit $result.ExitCode
