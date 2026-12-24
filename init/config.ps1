#Requires -Version 5.1
<#
.SYNOPSIS
    Functions for transforming and writing devcontainer configuration files.
.DESCRIPTION
    Everything here writes inside the destination's .devcontainer/ folder. The
    generated project's VS Code settings are a separate concern and live in
    vscode.ps1.
#>

function Add-FeaturesToConfig {
    <#
    .SYNOPSIS
        Injects the selected devcontainer features into devcontainer.json.
    .DESCRIPTION
        Builds an ordered features object keyed by feature URL (sorted for deterministic
        output), merges it back into the config with all keys alphabetically sorted,
        and overwrites the file with pretty-printed JSON.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER SelectedEntries
        Array of selected entry objects; entries without a .feature property are ignored.
    #>
    param([string]$FilePath, [array]$SelectedEntries)

    $config      = Read-JsonFile -FilePath $FilePath
    $featuresObj = [ordered]@{}
    foreach ($e in ($SelectedEntries | Where-Object { $null -ne $_.feature } | Sort-Object { $_.feature.url })) {
        $featuresObj[$e.feature.url] = $e.feature.options
    }

    Write-JsonFile -FilePath $FilePath -Config (Set-ConfigProperty -Config $config -Key 'features' -Value $featuresObj)
    Write-LogEntry "Features injected ($(@($SelectedEntries | Where-Object { $null -ne $_.feature }).Count) selected)" -Status Success
}

function Write-MountsArray {
    <#
    .SYNOPSIS
        Overwrites devcontainer.json's "mounts" property with the given list of
        mount strings.
    .DESCRIPTION
        Because ConvertTo-Json serialises arrays of plain strings as JSON arrays of
        strings (which is correct), but the mounts property in devcontainer.json must
        be a JSON array of strings rather than an array of objects, a placeholder
        string is inserted first and then replaced in the raw JSON to preserve the
        correct array-of-strings structure after pretty-printing.
        Mounts are alphabetically sorted before writing, purely for a stable, readable
        diff in devcontainer.json - mount order has no functional effect on the
        container. Shared write path behind Add-MountsToConfig and
        Add-ExtraFolderMountsToConfig.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER Mounts
        List of mount strings to write as the new "mounts" array (sorted before writing).
    .PARAMETER LogMessage
        Message passed to Write-LogEntry once the write succeeds.
    #>
    param([string]$FilePath, [array]$Mounts, [string]$LogMessage)

    $config       = Read-JsonFile -FilePath $FilePath
    $placeholder  = '__MOUNTS_ARRAY_PLACEHOLDER__'
    $mountsJson   = ConvertTo-JsonStringArray -Items ($Mounts | Sort-Object)
    $sortedConfig = Set-ConfigProperty -Config $config -Key 'mounts' -Value $placeholder
    Write-JsonFile -FilePath $FilePath -Config $sortedConfig -Replacements @{ $placeholder = $mountsJson }
    Write-LogEntry $LogMessage -Status Success
}

function Add-MountsToConfig {
    <#
    .SYNOPSIS
        Injects the required bind mounts into devcontainer.json.
    .DESCRIPTION
        Adds the secrets bind mount. Its source is the ${localEnv:DEVKIT_SECRETS_PATH}
        placeholder, never a path: the secrets path is a machine binding, kept per Docker
        context in the machine config (Set-MachineConfig) and passed to the runner by the
        host commands, so one definition serves every machine. Dockerfile/image
        configurations also mount the shared persistent-data volume; Compose owns that
        mount in docker-compose.yml.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    #>
    param([string]$FilePath, [bool]$UseCompose = $false)

    $mounts = [System.Collections.ArrayList]@()
    [void]$mounts.Add('source=${localEnv:DEVKIT_SECRETS_PATH},target=/root/.config/devcontainer/.env,type=bind,consistency=cached,readonly')
    if (-not $UseCompose) {
        [void]$mounts.Add('source=devcontainer-shared-data,target=/var/lib/devcontainer,type=volume')
    }

    Write-MountsArray -FilePath $FilePath -Mounts $mounts.ToArray() -LogMessage "Mounts injected ($($mounts.Count) total)"
}

function Add-ExtraFolderMountsToConfig {
    <#
    .SYNOPSIS
        Appends bind mount entries for extra workspace folders to devcontainer.json.
    .DESCRIPTION
        Reads the existing mounts array (already populated by Add-MountsToConfig),
        appends one bind mount per extra folder, and writes the result back. No-ops
        when ExtraFolders is empty, leaving devcontainer.json unchanged. The source
        names no machine path: it is ${localEnv:DEVKIT_EXTRA_<NAME>}, set by the host
        commands from the machine config (Set-MachineConfig).
        Mount format: source=${localEnv:DEVKIT_EXTRA_<NAME>},target=/workspace/<name>,type=bind,consistency=cached
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER ExtraFolders
        Array of extra folder objects (as returned by Get-ExtraFolderList).
    #>
    param([string]$FilePath, [array]$ExtraFolders)

    if ($ExtraFolders.Count -eq 0) { return }

    $config = Read-JsonFile -FilePath $FilePath
    $mounts = [System.Collections.ArrayList]::new()
    if ($null -ne $config.mounts) {
        @($config.mounts) | ForEach-Object { [void]$mounts.Add($_) }
    }

    foreach ($folder in $ExtraFolders) {
        $source = '${localEnv:' + (Get-ExtraFolderEnvName -Name $folder.Name) + '}'
        [void]$mounts.Add("source=$source,target=/workspace/$($folder.Name),type=bind,consistency=cached")
    }

    Write-MountsArray -FilePath $FilePath -Mounts $mounts.ToArray() -LogMessage "Extra folder mounts injected ($($ExtraFolders.Count) total)"
}

function Update-RemoteEnvInConfig {
    <#
    .SYNOPSIS
        Applies additions/overrides to a config's remoteEnv, keeping it alphabetically
        sorted, and returns the updated config object (not yet written to disk).
    .DESCRIPTION
        Reads the existing remoteEnv, drops any RemoveKeys, applies Updates (added or
        overwritten), and re-sorts once. Shared read-modify-sort path behind every
        Set-*InConfig function that edits remoteEnv.
    .PARAMETER Config
        Config object as returned by Read-JsonFile.
    .PARAMETER Updates
        Hashtable of remoteEnv keys to add or overwrite.
    .PARAMETER RemoveKeys
        Optional list of remoteEnv keys to drop before applying Updates.
    .OUTPUTS
        The config object with remoteEnv replaced by the updated, sorted version.
    #>
    param($Config, [hashtable]$Updates = @{}, [string[]]$RemoveKeys = @())

    $remoteEnv = [ordered]@{}
    foreach ($key in ($Config.remoteEnv.PSObject.Properties.Name | Where-Object { $_ -notin $RemoveKeys })) {
        $remoteEnv[$key] = $Config.remoteEnv.$key
    }
    foreach ($key in $Updates.Keys) { $remoteEnv[$key] = $Updates[$key] }

    $sortedRemoteEnv = [ordered]@{}
    foreach ($key in ($remoteEnv.Keys | Sort-Object)) { $sortedRemoteEnv[$key] = $remoteEnv[$key] }

    return Set-ConfigProperty -Config $Config -Key 'remoteEnv' -Value $sortedRemoteEnv
}

function Set-ExtraFoldersInConfig {
    <#
    .SYNOPSIS
        Sets the EXTRA_FOLDER_N env vars in remoteEnv, one per extra workspace folder.
    .DESCRIPTION
        No-ops when ExtraFolders is empty, leaving remoteEnv unchanged.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER ExtraFolders
        Array of extra folder objects (as returned by Get-ExtraFolderList).
    #>
    param([string]$FilePath, [array]$ExtraFolders)

    if ($ExtraFolders.Count -eq 0) { return }

    $updates = @{}
    for ($i = 0; $i -lt $ExtraFolders.Count; $i++) {
        $updates["EXTRA_FOLDER_$($i + 1)"] = $ExtraFolders[$i].Name
    }

    $config = Read-JsonFile -FilePath $FilePath
    Write-JsonFile -FilePath $FilePath -Config (Update-RemoteEnvInConfig -Config $config -Updates $updates)
    Write-LogEntry "Extra folders set ($($ExtraFolders.Count))" -Status Success
}

function Set-GitIdentityInConfig {
    <#
    .SYNOPSIS
        Sets GIT_USER and GIT_EMAIL in remoteEnv to the identity the picker collected.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER GitUser
        The git user name.
    .PARAMETER GitEmail
        The git email.
    #>
    param([string]$FilePath, [string]$GitUser, [string]$GitEmail)

    $config = Read-JsonFile -FilePath $FilePath
    Write-JsonFile -FilePath $FilePath -Config (Update-RemoteEnvInConfig -Config $config -Updates @{ GIT_USER = $GitUser; GIT_EMAIL = $GitEmail })
    Write-LogEntry "Git identity set ($GitUser)" -Status Success
}

function Copy-ConfigurationFiles {
    <#
    .SYNOPSIS
        Copies the devcontainer template files to the destination and applies all
        project-specific substitutions.
    .DESCRIPTION
        Creates the destination and .devcontainer sub-folder if needed, copies the
        Dockerfile and .dockerignore, then selects the correct devcontainer.json
        template (standard vs. compose), applies project-name substitution, injects
        features, mounts, each entry's declared environment, and the repo sources.
        Multi-repo projects and projects with extra folders open the /workspace root;
        a single repository opens /workspace/<project>. All modes retain one project
        volume at /workspace, while Compose declares its mounts in docker-compose.yml.
    .PARAMETER Source
        Path to the source template directory (typically $PSScriptRoot).
    .PARAMETER Destination
        Absolute path to the destination project folder.
    .PARAMETER ProjectName
        Project name used to replace the "project-name" placeholder.
    .PARAMETER UseCompose
        When $true, copies devcontainer.compose.json as devcontainer.json.
    .PARAMETER SelectedEntries
        Array of selected entry objects forwarded to the config injection functions.
    .PARAMETER Entries
        The whole entry manifest, so deselected entries can contribute their envOff.
    .PARAMETER CodingAgents
        Ids of the selected coding agents, written to remoteEnv as CODING_AGENTS.
        Optional - when empty, the template's CODING_AGENTS is kept.
    .PARAMETER RepoList
        Array of fully normalised repository URLs. When more than one URL is supplied,
        multi-repo volume layout is applied.
    .PARAMETER ExtraFolders
        Array of extra workspace folder objects (as returned by Get-ExtraFolderList).
        Optional - when empty, devcontainer.json and docker-compose.yml are generated
        exactly as they are without extra folders.
    .PARAMETER GitUser
        Git user name written to remoteEnv.GIT_USER.
    .PARAMETER GitEmail
        Git email written to remoteEnv.GIT_EMAIL.
    #>
    param(
        [string]$Source,
        [string]$Destination,
        [string]$ProjectName,
        [bool]$UseCompose,
        [array]$SelectedEntries,
        [array]$Entries = @(),
        [string[]]$CodingAgents = @(),
        [string[]]$RepoList = @(),
        [array]$ExtraFolders = @(),
        [string]$GitUser = '',
        [string]$GitEmail = ''
    )

    $destDevContainerPath = Join-Path -Path $Destination -ChildPath $DevContainerFolderName

    foreach ($dir in @($Destination, $destDevContainerPath)) {
        if (-not (Test-Path -Path $dir -PathType Container)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
            Write-Message "Created: $dir" -Level "Success"
        }
    }

    foreach ($file in @($DockerIgnoreFile, $DockerfileName)) {
        $src  = Join-Path -Path $Source -ChildPath $file
        $dest = Join-Path -Path $destDevContainerPath -ChildPath $file
        if (Test-Path -Path $src -PathType Leaf) {
            Copy-Item -Path $src -Destination $dest -Force
            Write-LogEntry $file -Status Success
        } else {
            Write-LogEntry "File not found: $file" -Status Warning
        }
    }

    if ($UseCompose) {
        $srcConfig   = Join-Path -Path $Source -ChildPath $DevContainerJsonCompose
        $configLabel = "devcontainer.json (compose)"
    } else {
        $srcConfig   = Join-Path -Path $Source -ChildPath $DevContainerJson
        $configLabel = "devcontainer.json (standard)"
    }

    $destConfig = Join-Path -Path $destDevContainerPath -ChildPath $DevContainerJson

    if (Test-Path -Path $srcConfig -PathType Leaf) {
        Copy-Item -Path $srcConfig -Destination $destConfig -Force
        Write-LogEntry $configLabel -Status Success
        Replace-ProjectNamePlaceholder -FilePath $destConfig -ProjectName $ProjectName
        Add-FeaturesToConfig           -FilePath $destConfig -SelectedEntries $SelectedEntries
        Add-MountsToConfig             -FilePath $destConfig -UseCompose $UseCompose
        Set-EntryEnvInConfig           -FilePath $destConfig -Entries $Entries -SelectedEntries $SelectedEntries
        Set-CodingAgentsInConfig       -FilePath $destConfig -CodingAgents $CodingAgents
        Set-RepoSourcesInConfig        -FilePath $destConfig -RepoList $RepoList
        Set-GitIdentityInConfig        -FilePath $destConfig -GitUser $GitUser -GitEmail $GitEmail

        if ($RepoList.Count -gt 1 -or $ExtraFolders.Count -gt 0) {
            Set-WorkspaceMountInConfig -FilePath $destConfig -ProjectName $ProjectName -UseCompose $UseCompose
        }

        Add-ExtraFolderMountsToConfig -FilePath $destConfig -ExtraFolders $ExtraFolders
        Set-ExtraFoldersInConfig      -FilePath $destConfig -ExtraFolders $ExtraFolders

        if ($UseCompose) {
            $templateFile = Join-Path -Path $Source -ChildPath $DockerComposeYml
            New-ComposeWithRepoVolumes -TemplateFile $templateFile -ProjectName $ProjectName `
                -RepoList $RepoList -Destination $destDevContainerPath
        }
    } else {
        Write-LogEntry "Template not found: $srcConfig" -Status Error
        throw "Missing template: $srcConfig"
    }
}

function Replace-ProjectNamePlaceholder {
    <#
    .SYNOPSIS
        Replaces every occurrence of the literal string "project-name" in a file
        with the actual project name.
    .PARAMETER FilePath
        Absolute path to the file to update. No-ops silently if the file does not exist.
    .PARAMETER ProjectName
        The project name to substitute in place of "project-name".
    #>
    param([string]$FilePath, [string]$ProjectName)
    if (Test-Path -Path $FilePath -PathType Leaf) {
        [System.IO.File]::WriteAllText($FilePath, ((Get-Content -Path $FilePath -Raw) -replace 'project-name', $ProjectName))
        Write-LogEntry "project-name -> $ProjectName" -Status Success
    }
}

function Set-EntryEnvInConfig {
    <#
    .SYNOPSIS
        Merges each entry's declared environment into remoteEnv of devcontainer.json:
        a selected entry's "env" pairs, a deselected entry's "envOff" pairs.
    .DESCRIPTION
        Entries without the matching field contribute nothing. The file is left
        untouched when no entry declares anything.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER Entries
        The whole entry manifest; an entry absent from SelectedEntries is deselected.
    .PARAMETER SelectedEntries
        Array of selected entry objects.
    #>
    param([string]$FilePath, [array]$Entries = @(), [array]$SelectedEntries = @())

    $selectedKeys = @($SelectedEntries | ForEach-Object { $_.key })
    $declared = @($SelectedEntries | ForEach-Object { $_.env }) +
                @($Entries | Where-Object { $_.key -notin $selectedKeys } | ForEach-Object { $_.envOff })
    $updates = @{}
    foreach ($pairs in ($declared | Where-Object { $null -ne $_ })) {
        foreach ($p in $pairs.PSObject.Properties) { $updates[$p.Name] = [string]$p.Value }
    }
    if ($updates.Count -eq 0) { return }

    $config = Read-JsonFile -FilePath $FilePath
    Write-JsonFile -FilePath $FilePath -Config (Update-RemoteEnvInConfig -Config $config -Updates $updates)
    Write-LogEntry "Entry environment set ($($updates.Count) variables)" -Status Success
}

function Set-CodingAgentsInConfig {
    <#
    .SYNOPSIS
        Writes the selected coding agents into remoteEnv of devcontainer.json as
        CODING_AGENTS, their ids separated by spaces.
    .DESCRIPTION
        No-ops when CodingAgents is empty, leaving remoteEnv unchanged.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER CodingAgents
        Ids of the selected coding agents, in the order to write them.
    #>
    param([string]$FilePath, [string[]]$CodingAgents = @())

    if ($CodingAgents.Count -eq 0) { return }

    $config = Read-JsonFile -FilePath $FilePath
    Write-JsonFile -FilePath $FilePath -Config (Update-RemoteEnvInConfig -Config $config -Updates @{ CODING_AGENTS = ($CodingAgents -join ' ') })
    Write-LogEntry "Coding agents set ($($CodingAgents -join ' '))" -Status Success
}

function Set-WorkspaceMountInConfig {
    <#
    .SYNOPSIS
        Updates workspaceFolder (and, outside compose mode, workspaceMount) in
        devcontainer.json to the shared /workspace root layout.
    .DESCRIPTION
        Used for multi-repo projects, and for single-repo projects with extra folders
        (see Copy-ConfigurationFiles) - both need /workspace itself, rather than a
        single project folder, to be what VS Code attaches to and mounts, so sibling
        folders (other repos, extra folders, the generated .code-workspace file) are
        visible from the first attach.
        workspaceMount is only ever set outside compose mode: per the devcontainer.json
        schema it's an image/Dockerfile-only property, invalid alongside
        dockerComposeFile - compose mode mounts /workspace entirely through
        docker-compose.yml (see New-ComposeWithRepoVolumes), so workspaceFolder alone
        is enough there.
    .PARAMETER FilePath
        Absolute path to the devcontainer.json file to update.
    .PARAMETER ProjectName
        Project name used to construct the workspace root volume name.
    .PARAMETER UseCompose
        When $true, workspaceMount is omitted (and removed if already present)
        instead of being set.
    #>
    param([string]$FilePath, [string]$ProjectName, [bool]$UseCompose = $false)

    $config  = Read-JsonFile -FilePath $FilePath
    $allKeys = @($config.PSObject.Properties.Name | Where-Object { $_ -notin @('workspaceFolder', 'workspaceMount') }) +
               'workspaceFolder'
    if (-not $UseCompose) { $allKeys += 'workspaceMount' }
    $allKeys = $allKeys | Sort-Object

    # why: assigned directly, never through a switch's output, which unrolls a one-element array
    $sorted = [ordered]@{}
    foreach ($k in $allKeys) { $sorted[$k] = $config.$k }
    $sorted['workspaceFolder'] = '/workspace'
    if (-not $UseCompose) { $sorted['workspaceMount'] = "source=$ProjectName-data,target=/workspace,type=volume" }
    Write-JsonFile -FilePath $FilePath -Config $sorted

    if ($UseCompose) {
        Write-LogEntry "workspaceFolder promoted to /workspace" -Status Success
    } else {
        Write-LogEntry "workspaceMount updated to $ProjectName-data" -Status Success
    }
}

function Set-MachineConfig {
    <#
    .SYNOPSIS
        Records the secrets path and the extra folders' host paths for a Docker
        context in this PC's machine config, %LOCALAPPDATA%\devkit\machines.json.
    .DESCRIPTION
        The machine config holds the per-machine values the generated definition no
        longer embeds, keyed by Docker context name: secretsPath (the .env bind-mount
        source on that daemon), identityFile (the SSH key ssh-entry names) and
        extraFolders (per project, each extra folder's name to its host path, so two
        projects' folders of the same name never share a path). The host commands
        read it. Only this context's secretsPath and this project's given folders are
        replaced; every other context, project, folder and field is kept. A blank
        context means the active one.
    .PARAMETER DockerContext
        The Docker context name, or blank for the active context.
    .PARAMETER SecretsPath
        The secrets file mount source on that context's daemon.
    .PARAMETER ProjectName
        The project the extra folders belong to.
    .PARAMETER ExtraFolders
        Array of extra folder objects (as returned by Get-ExtraFolderList).
    #>
    param([string]$DockerContext, [string]$SecretsPath, [string]$ProjectName, [array]$ExtraFolders = @())

    if ([string]::IsNullOrWhiteSpace($DockerContext)) {
        $DockerContext = 'default'
        if (Get-Command docker -ErrorAction Ignore) {
            $active = (& docker context show 2>$null)
            if ($LASTEXITCODE -eq 0 -and $active) { $DockerContext = "$active".Trim() }
        }
    }

    $path = Join-Path -Path (Join-Path -Path $env:LOCALAPPDATA -ChildPath 'devkit') -ChildPath 'machines.json'
    $machines = [ordered]@{}
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        foreach ($p in (Read-JsonFile -FilePath $path).PSObject.Properties) { $machines[$p.Name] = $p.Value }
    }
    $entry = [ordered]@{}
    if ($machines.Contains($DockerContext)) {
        foreach ($p in $machines[$DockerContext].PSObject.Properties) { $entry[$p.Name] = $p.Value }
    }
    $entry['secretsPath'] = $SecretsPath
    if ($ExtraFolders.Count -gt 0) {
        $byProject = [ordered]@{}
        if ($entry.Contains('extraFolders')) {
            foreach ($p in $entry['extraFolders'].PSObject.Properties) { $byProject[$p.Name] = $p.Value }
        }
        $folders = [ordered]@{}
        if ($byProject.Contains($ProjectName)) {
            foreach ($p in $byProject[$ProjectName].PSObject.Properties) { $folders[$p.Name] = $p.Value }
        }
        foreach ($folder in $ExtraFolders) { $folders[$folder.Name] = Get-ExtraFolderMachinePath -Folder $folder }
        $byProject[$ProjectName] = [pscustomobject]$folders
        $entry['extraFolders'] = [pscustomobject]$byProject
    }
    $machines[$DockerContext] = [pscustomobject]$entry

    New-Item -ItemType Directory -Force -Path (Split-Path -Path $path) | Out-Null
    Write-JsonFile -FilePath $path -Config ([pscustomobject]$machines)
    Write-LogEntry "Machine config: $DockerContext secrets path recorded" -Status Success
}

function Set-ProjectFolder {
    <#
    .SYNOPSIS
        Records where a project's definition lives on this PC, in
        %LOCALAPPDATA%\devkit\projects.json, so the host commands find it by name.
    .DESCRIPTION
        Only this project's entry is replaced; every other one is kept.
    .PARAMETER ProjectName
        The project name, the key.
    .PARAMETER Destination
        Absolute path to the project folder (the parent of .devcontainer).
    #>
    param([string]$ProjectName, [string]$Destination)

    $path = Join-Path -Path (Join-Path -Path $env:LOCALAPPDATA -ChildPath 'devkit') -ChildPath 'projects.json'
    $projects = [ordered]@{}
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        foreach ($p in (Read-JsonFile -FilePath $path).PSObject.Properties) { $projects[$p.Name] = $p.Value }
    }
    $projects[$ProjectName] = $Destination

    New-Item -ItemType Directory -Force -Path (Split-Path -Path $path) | Out-Null
    Write-JsonFile -FilePath $path -Config ([pscustomobject]$projects)
    Write-LogEntry "Project folder recorded for $ProjectName" -Status Success
}
