# Registers the Ablierated Media Downloader native messaging host for Firefox / Tor Browser.
#
# Firefox looks under HKCU\Software\Mozilla\NativeMessagingHosts and authorises callers by
# add-on id (allowed_extensions), unlike Chrome which uses allowed_origins. The Gecko build
# uses a fixed id, so no argument is needed.
#
# Usage: powershell -File scripts\register-native-host-firefox.ps1

$ErrorActionPreference = 'Stop'

$addonId = 'ablierated-media-downloader@ablierated'

$extensionRoot = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$hostDir = Join-Path $extensionRoot 'native-host'
$batPath = Join-Path $hostDir 'com.ablierated.media_downloader.bat'
$hostManifestPath = Join-Path $hostDir 'com.ablierated.media_downloader.json'

if (-not (Test-Path -LiteralPath $batPath)) {
    throw "Host launcher not found: $batPath"
}
if (-not (Test-Path -LiteralPath $hostManifestPath)) {
    throw "Host manifest not found: $hostManifestPath"
}

$manifest = Get-Content -LiteralPath $hostManifestPath -Raw | ConvertFrom-Json
if (-not $manifest.allowed_extensions) {
    $manifest | Add-Member -NotePropertyName allowed_extensions -NotePropertyValue @($addonId) -Force
} elseif ($manifest.allowed_extensions -notcontains $addonId) {
    $manifest.allowed_extensions = @($manifest.allowed_extensions) + $addonId
}

# Firefox parses this manifest with a strict JSON reader that rejects a UTF-8 BOM, so it
# must be written as BOM-less UTF-8. Set-Content -Encoding UTF8 would add one.
$json = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($hostManifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))

$registryPath = 'HKCU:\Software\Mozilla\NativeMessagingHosts\com.ablierated.media_downloader'
New-Item -Path $registryPath -Force | Out-Null
Set-ItemProperty -Path $registryPath -Name '(Default)' -Value $hostManifestPath

Write-Output "Firefox/Tor native host registered."
Write-Output "  Host manifest : $hostManifestPath"
Write-Output "  Registry key  : $registryPath"
Write-Output "  Allowed add-on: $addonId"
