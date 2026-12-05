# Registers the Ablierated Media Downloader native messaging host for Chrome.
# Usage: powershell -File scripts\register-native-host.ps1 -ExtensionId <ID from chrome://extensions/>
#            [-LibraryTarget \\server\share\Downloads] [-AsUNC]
# -LibraryTarget writes native-host\library-target.txt, the folder the extension asks the
#            host for when the user has not chosen a download location.
# -AsUNC rewrites the launcher path through the drive mapping, because a mapped drive
#            letter exists only inside the session that mapped it and Chrome spawns the
#            host outside that session.
# -FfmpegPath / -YtdlpPath / -PythonPath write native-host\tool-paths.txt. Chrome hands
#            the host a PATH that carries only the system folders, so a tool installed
#            anywhere else has to be named with an absolute path on this machine.
#            Example: -FfmpegPath C:\AI-Apps\HypnoForge\tools\ffmpeg.exe

param(
    [Parameter(Mandatory = $true)]
    [string]$ExtensionId,

    [string]$LibraryTarget,

    [string]$FfmpegPath,

    [string]$YtdlpPath,

    [string]$PythonPath,

    [string]$Roots,

    [switch]$AsUNC
)

$ErrorActionPreference = 'Stop'

# M-24: the native host's path confinement reads its roots from this user
# environment variable. Default is the operator's Downloads folder plus the
# temp dir (the pipeline's scratch); pass -Roots for a library share or
# another layout. Without it the host logs once and runs unrestricted.
if (-not $Roots) {
    $Roots = "$env:USERPROFILE\Downloads;$env:TEMP"
}
[Environment]::SetEnvironmentVariable('ABLIERATED_HOST_ROOTS', $Roots, 'User')

function Convert-MappedDriveToUNC {
    param([string]$Path)

    # Only a bare drive letter can be a mapped one; a UNC path is already session-independent.
    if ($Path -notmatch '^[A-Za-z]:[\\/]') {
        return $Path
    }
    $drive = $Path.Substring(0, 1).ToUpper()
    $tail = $Path.Substring(2)
    $mapping = $null
    foreach ($line in (net use 2>$null)) {
        if ($line -match ('^([A-Z]):\s+(\\\\\S+)')) {
            if ($matches[1] -eq $drive) {
                $mapping = $matches[2]
                break
            }
        }
    }
    if (-not $mapping) {
        Write-Warning "Drive $drive`: is not mapped in this session, so $Path stays as it is."
        return $Path
    }
    return ($mapping + $tail)
}

$extensionRoot = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$hostDir = Join-Path $extensionRoot 'native-host'
$batPath = Join-Path $hostDir 'com.ablierated.media_downloader.bat'
$hostManifestPath = Join-Path $hostDir 'com.ablierated.media_downloader.json'

if (-not (Test-Path -LiteralPath $batPath)) {
    throw "Host launcher not found: $batPath"
}

if ($AsUNC) {
    $uncBat = Convert-MappedDriveToUNC $batPath
    if (-not (Test-Path -LiteralPath $uncBat)) {
        # A wrong mapping would break the host outright, so refuse rather than register
        # a launcher Chrome will never find.
        throw "-AsUNC resolved to '$uncBat', which does not exist. Not registering."
    }
    $batPath = $uncBat
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
    # M-58: a malformed id registers a host no extension will ever reach.
    # Refuse instead of warning.
    throw "Extension ID '$ExtensionId' does not look like a Chrome extension ID (32 chars a-p)."
}

# Read-modify-write: the same manifest is shared with the Firefox script and may
# already carry ids (this folder is installed twice) and allowed_extensions. A
# from-scratch rebuild silently dropped both.
$existing = @{}
if (Test-Path -LiteralPath $hostManifestPath) {
    try {
        $parsed = Get-Content -LiteralPath $hostManifestPath -Raw | ConvertFrom-Json
        foreach ($property in $parsed.PSObject.Properties) {
            $existing[$property.Name] = $property.Value
        }
    } catch {
        Write-Warning "Existing host manifest is unreadable; rebuilding it."
    }
}

# M-58: replace, not accumulate. The old union kept every stale extension id
# alive forever; the manifest carries exactly this id.
$origins = @("chrome-extension://$ExtensionId/")

$hostManifest = [ordered]@{
    path             = $batPath
    description      = if ($existing['description']) { $existing['description'] } else { 'Ablierated Media Downloader ffmpeg native host (TS to MP4 remux)' }
    name             = 'com.ablierated.media_downloader'
    type             = 'stdio'
    allowed_origins  = $origins
}
if ($existing['allowed_extensions']) {
    $hostManifest['allowed_extensions'] = @($existing['allowed_extensions'])
}

# Chrome reads the manifest as UTF-8. PowerShell 5.1's -Encoding UTF8 writes a
# BOM, which older Chrome builds choke on, so use the BOM-less encoding when the
# runtime offers it.
$json = $hostManifest | ConvertTo-Json -Depth 5
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($hostManifestPath, $json, $utf8NoBom)

$registryPath = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.ablierated.media_downloader'
New-Item -Path $registryPath -Force | Out-Null
Set-ItemProperty -Path $registryPath -Name '(Default)' -Value $hostManifestPath

$libraryTargetPath = Join-Path $hostDir 'library-target.txt'
if ($LibraryTarget) {
    # Same BOM rule as the manifest: host.js reads the first line as a path, and a
    # PowerShell 5.1 UTF8 BOM would become part of it.
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($libraryTargetPath, ($LibraryTarget.Trim() + [Environment]::NewLine), $utf8NoBom)
}

$toolPathsPath = Join-Path $hostDir 'tool-paths.txt'
$toolEntries = [ordered]@{}
if (Test-Path -LiteralPath $toolPathsPath) {
    # Read-modify-write again: an existing file may name tools this run was not asked
    # about, and dropping them would break those code paths.
    foreach ($line in (Get-Content -LiteralPath $toolPathsPath)) {
        if ($line -match '^\s*([A-Za-z0-9_.\-]+)\s*=\s*(.+)$') {
            $toolEntries[$matches[1].ToLower()] = $matches[2].Trim()
        }
    }
}
$requested = [ordered]@{ ffmpeg = $FfmpegPath; ytdlp = $YtdlpPath; python = $PythonPath }
foreach ($name in $requested.Keys) {
    $value = $requested[$name]
    if ($value) {
        $value = $value.Trim()
        if (-not (Test-Path -LiteralPath $value)) {
            Write-Warning "$name path '$value' does not exist on this machine; the host will fall back to PATH for it."
        }
        $toolEntries[$name] = $value
    }
}
if ($toolEntries.Count -gt 0) {
    $lines = @('# Machine-local tool locations read by native-host/host.js.',
        '# Absolute paths only: Chrome spawns the host without the interactive PATH.')
    foreach ($name in ($toolEntries.Keys | Sort-Object)) {
        $lines += "$name=$($toolEntries[$name])"
    }
    [System.IO.File]::WriteAllText($toolPathsPath, (($lines -join [Environment]::NewLine) + [Environment]::NewLine), $utf8NoBom)
}

Write-Output "Native host registered."
Write-Output "  Host manifest: $hostManifestPath"
Write-Output "  Registry key : $registryPath"
Write-Output "  Allowed for  : $($origins -join ', ')"
if (Test-Path -LiteralPath $libraryTargetPath) {
    Write-Output "  Library target: $(Get-Content -LiteralPath $libraryTargetPath -Raw)"
} else {
    Write-Output '  Library target: none (pass -LibraryTarget \\server\share\Downloads to enable it)'
}
if (Test-Path -LiteralPath $toolPathsPath) {
    Write-Output "  Tool paths   : $(Get-Content -LiteralPath $toolPathsPath -Raw)"
} else {
    Write-Output '  Tool paths   : none (pass -FfmpegPath ... to pin tools Chrome cannot see on its PATH)'
}
Write-Output "Reload the extension in chrome://extensions/ to pick up the nativeMessaging permission."
