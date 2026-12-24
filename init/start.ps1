# The launcher's final step: brings the generated project up with the devkit host module and
# opens it in VS Code or names its ssh command, or prints the devkit commands to run later.
# Dot-sourced by project-init.ps1 after ui.ps1.

function Test-InputRedirected {
    <#
    .SYNOPSIS
        True when the launcher's input is not a console, so no prompt can be answered.
    #>
    [Console]::IsInputRedirected
}

function Read-StartChoice {
    <#
    .SYNOPSIS
        Asks how to start the project until the answer is one of the offered choices.
    #>
    Write-Host ""
    Write-Message "Start the project now?" -Level "Highlight"
    Write-Message "  [1] Bring it up and open it in VS Code" -Level "Info"
    Write-Message "  [2] Bring it up headless, to attach over SSH" -Level "Info"
    Write-Message "  [3] Not now" -Level "Info"
    while ($true) {
        switch ((Read-Host "Choice [1-3]").Trim()) {
            '1' { return 'vscode' }
            '2' { return 'headless' }
            '3' { return 'none' }
        }
        Write-Message "Answer 1, 2 or 3." -Level "Warning"
    }
}

function Start-InitializedProject {
    <#
    .SYNOPSIS
        Starts the generated project as chosen and returns the launcher's exit code.
    .PARAMETER Start
        vscode, headless or none; asked when omitted or empty (not chosen), and none when the input is redirected.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$ProjectName,
        [AllowEmptyString()][string]$DockerContext,
        # why: project-init passes its own -Start through, which is empty when the user gave none
        [ValidateSet('', 'vscode', 'headless', 'none')][string]$Start
    )
    if (-not $Start) {
        $Start = if (Test-InputRedirected) { 'none' } else { Read-StartChoice }
    }
    $devkitArgs = "--project $ProjectName"
    if ($DockerContext) { $devkitArgs += " --context $DockerContext" }
    if ($Start -eq 'none') {
        Write-Host ""
        Write-Message "Start the devcontainer with devkit.ps1, saved once next to the launcher:" -Level "Success"
        Write-Message "  Invoke-WebRequest https://raw.githubusercontent.com/cristianosouzapaz/devcontainer-scripts/stable/devkit.ps1 -OutFile devkit.ps1 -UseBasicParsing" -Level "Info"
        Write-Message "  powershell -ExecutionPolicy Bypass -File .\devkit.ps1 up $devkitArgs" -Level "Info"
        Write-Message "Then attach with: ssh $ProjectName" -Level "Info"
        return 0
    }

    Import-Module (Join-Path (Split-Path $PSScriptRoot) "host/DevkitHost.psm1") -Force
    $result = Invoke-DevkitUp -Project $ProjectName -Context $DockerContext
    $result.Lines | ForEach-Object { Write-Host $_ }
    if ($result.ExitCode -ne 0) { return $result.ExitCode }

    if ($Start -eq 'headless') {
        Write-Message "Attach with: ssh $ProjectName" -Level "Success"
        return 0
    }
    if (-not (Get-Command code -ErrorAction Ignore)) {
        Write-Host "refused: the VS Code command line (code) is not on PATH: open VS Code and run Dev Containers: Attach to Running Container, or add code to PATH"
        return 2
    }
    & code --folder-uri (Get-DevkitAttachUri -Project $ProjectName -Context $DockerContext) | Out-Null
    0
}
