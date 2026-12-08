# run-jff.ps1 - one-command JustFor.Fans ClearKey acquire.
#
# ClearKey needs no device: WIDEPIPE_WVD_PATH is deliberately removed below.
# Cookies and x-csrf-token live in widepipe/targets.local.toml (git-ignored).
#
# Refresh CSRF: if a run fails with 403 and the reason names WIDEPIPE_CSRF_TOKEN,
# recapture x-csrf-token from the page's own /ajax/video-key.php request
# (DevTools -> Network -> the POST) and update [session].headers in
# targets.local.toml, or pass -Csrf for this run only.
#
# Usage:
#   .\run-jff.ps1 -Manifest <signed .mpd URL> -Input <encrypted.mp4>
#   .\run-jff.ps1 -Manifest "file_id=...&t=...&s=..." -Input <encrypted.mp4>
#   .\run-jff.ps1 -Batch .\jff-list.txt          # keys only, plan stage
#   .\run-jff.ps1 -Manifest <url> -Input <file> -Play
#
# -Input is the encrypted media the extension/hub already saved; core does not
# fetch segments. Output is named into media-out/ as
# widepipe-justforfans-<date>-<quality>.mp4.

param(
    [Parameter(Mandatory = $true, Position = 0)][string]$Manifest,
    [Alias("Input")][string]$InputFile,
    [Alias("Audio")][string]$AudioInput,
    [string]$Quality = "540p",
    [string]$Csrf = "",
    [switch]$Batch,
    [switch]$Play,
    [switch]$PlanOnly
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$media = Join-Path $root "media-out"
New-Item -ItemType Directory -Force -Path $media | Out-Null

$env:WIDEPIPE_ENABLE_LIVE_PATH = "1"
$env:WIDEPIPE_ALLOW_DEV_TARGETS = "1"
if (-not $PlanOnly) { $env:WIDEPIPE_EXECUTE = "1" }
Remove-Item Env:WIDEPIPE_WVD_PATH -ErrorAction SilentlyContinue

if (-not $env:WIDEPIPE_MP4DECRYPT) {
    $candidate = "C:\AI-Apps\Bento4\mp4decrypt.exe"
    if (Test-Path $candidate) { $env:WIDEPIPE_MP4DECRYPT = $candidate }
}
if (-not $env:WIDEPIPE_FFMPEG) {
    $ffmpeg = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($ffmpeg) { $env:WIDEPIPE_FFMPEG = $ffmpeg.Source }
}

$python = if ($env:WIDEPIPE_PYTHON) { $env:WIDEPIPE_PYTHON } else { "python" }
$stamp = Get-Date -Format "yyyy-MM-dd"
$baseName = "widepipe-justforfans-$stamp-$Quality"
$output = Join-Path $media "$baseName.mp4"
if (Test-Path $output) {
    $output = Join-Path $media "$baseName-$(Get-Date -Format 'HHmmss').mp4"
}

if (-not (Test-Path (Join-Path $PSScriptRoot "targets.local.toml"))) {
    Write-Error "widepipe/targets.local.toml is missing; create it with [session].headers (Cookie, User-Agent, Referer, x-csrf-token)."
    exit 2
}

$cli = @(
    "-m", "widepipe", "acquire",
    "--provider", "clearkey",
    "--licence-client", "clearkey",
    "--no-dry-run",
    "--emit-keys",
    "--gate="
)
$execute = (-not $PlanOnly) -and ((-not $Batch) -or $InputFile)
if ($execute) { $cli += "--execute" }
if ($InputFile) { $cli += @("--input", (Resolve-Path $InputFile).Path) }
if ($Csrf) { $cli += @("--header", "x-csrf-token: $Csrf") }

if ($Batch) {
    $batchFile = (Resolve-Path $Manifest).Path
    $cli += @(
        "--batch", $batchFile,
        "--batch-service-url", "https://justfor.fans/vl.php?",
        "--batch-log", (Join-Path $media "batch-$stamp.jsonl"),
        "--output", $output
    )
} else {
    if (-not $PlanOnly -and -not $InputFile) {
        Write-Error "Single-item execution needs -Input <encrypted.mp4>; pass -PlanOnly for keys only."
        exit 2
    }
    if ($Manifest -match '^https?://') {
        $url = $Manifest
    } elseif ($Manifest -match '^file_id=') {
        $url = "https://justfor.fans/vl.php?$Manifest"
        if ($url -notmatch '[?&]x=') { $url += "&x=.mpd" }
    } else {
        $url = "https://justfor.fans/vl.php?file_id=$Manifest&x=.mpd"
    }
    $cli += @($url, "--output", $output)
}

Push-Location $PSScriptRoot
try {
    $lines = & $python @cli 2>&1
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}

$lines | ForEach-Object { Write-Output $_ }
if ($code -ne 0) { exit $code }

$last = $lines | Select-Object -Last 1
try { $json = $last | ConvertFrom-Json } catch { exit 1 }
if (-not $json.ok) { exit 1 }

if ($AudioInput -and $json.content_keys) {
    $key = $json.content_keys[0]
    $ffmpegPath = if ($env:WIDEPIPE_FFMPEG) { $env:WIDEPIPE_FFMPEG } else { (Get-Command ffmpeg).Source }
    $audioDec = Join-Path $env:TEMP "widepipe-audio-$PID.mp4"
    $muxed = Join-Path $env:TEMP "widepipe-mux-$PID.mp4"
    & $ffmpegPath -y -v error -decryption_key $key -i (Resolve-Path $AudioInput).Path -c copy $audioDec
    if ($LASTEXITCODE -eq 0) {
        & $ffmpegPath -y -v error -i $output -i $audioDec -c copy -movflags +faststart $muxed
        if ($LASTEXITCODE -eq 0) { Move-Item -Force $muxed $output }
    }
    Remove-Item $audioDec, $muxed -ErrorAction SilentlyContinue
}

if ($Play -and (Test-Path $output)) {
    $vlc = "C:\Program Files\VideoLAN\VLC\vlc.exe"
    if (Test-Path $vlc) { Start-Process $vlc -ArgumentList "`"$output`"" }
}
exit 0
