# Registers the Ablierated Media Downloader native messaging host for Chrome.
# Usage: powershell -File scripts\register-native-host.ps1 -ExtensionId <ID from chrome://extensions/>

param(
    [Parameter(Mandatory = $true)]
    [string]$ExtensionId
)

$ErrorActionPreference = 'Stop'

$extensionRoot = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$hostDir = Join-Path $extensionRoot 'native-host'
$batPath = Join-Path $hostDir 'com.ablierated.media_downloader.bat'
$hostManifestPath = Join-Path $hostDir 'com.ablierated.media_downloader.json'

if (-not (Test-Path -LiteralPath $batPath)) {
    throw "Host launcher not found: $batPath"
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
    Write-Warning "Extension ID '$ExtensionId' does not look like a Chrome extension ID (32 chars a-p)."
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

$origins = @($existing['allowed_origins']) + "chrome-extension://$ExtensionId/"
$origins = @($origins | Where-Object { $_ } | Select-Object -Unique)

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

Write-Output "Native host registered."
Write-Output "  Host manifest: $hostManifestPath"
Write-Output "  Registry key : $registryPath"
Write-Output "  Allowed for  : $($origins -join ', ')"
Write-Output "Reload the extension in chrome://extensions/ to pick up the nativeMessaging permission."
