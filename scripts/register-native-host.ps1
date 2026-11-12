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

$hostManifest = @{
    name             = 'com.ablierated.media_downloader'
    description      = 'Ablierated Media Downloader ffmpeg native host (TS to MP4 remux)'
    path             = $batPath
    type             = 'stdio'
    allowed_origins   = @("chrome-extension://$ExtensionId/")
}

$hostManifest | ConvertTo-Json | Set-Content -LiteralPath $hostManifestPath -Encoding UTF8

$registryPath = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.ablierated.media_downloader'
New-Item -Path $registryPath -Force | Out-Null
Set-ItemProperty -Path $registryPath -Name '(Default)' -Value $hostManifestPath

Write-Output "Native host registered."
Write-Output "  Host manifest: $hostManifestPath"
Write-Output "  Registry key : $registryPath"
Write-Output "  Allowed for  : chrome-extension://$ExtensionId/"
Write-Output "Reload the extension in chrome://extensions/ to pick up the nativeMessaging permission."
