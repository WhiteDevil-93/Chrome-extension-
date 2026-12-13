#requires -Version 7
<#
  Static analysis over the downloader's privilege surface (RT-2026-014, F1 class:
  URL normalization). Read-only; reports land in scripts\sast\, which is ignored
  by git. A missing tool is recorded, not fatal, so the lane can be re-run after
  installing it.
#>
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Continue'
$out = Join-Path $PSScriptRoot 'sast'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$stamp = Get-Date -Format 'yyyyMMddTHHmmss'
$summary = Join-Path $out "summary-$stamp.txt"

function Note([string]$line) {
  $line | Tee-Object -FilePath $summary -Append
}

$targets = @('native-host\bypass.py', 'native-host\host.js', 'content.js', 'background.js') |
  ForEach-Object { Join-Path $Repo $_ } | Where-Object { Test-Path $_ }

Note "targets: $($targets.Count)"
Note "stamp: $stamp"

if (Get-Command semgrep -ErrorAction SilentlyContinue) {
  Note 'semgrep: run'
  & semgrep scan --config auto --json --output (Join-Path $out "semgrep-$stamp.json") @targets 2>&1 |
    Select-Object -Last 20 | Tee-Object -FilePath (Join-Path $out "semgrep-$stamp.log")
} else {
  Note 'semgrep: MISSING (pip install semgrep)'
}

Push-Location $Repo
if (Test-Path 'node_modules\eslint-plugin-security') {
  Note 'eslint-security: run'
  & npx eslint --no-eslintrc --parser-options ecmaVersion:2023 --plugin security `
    --rule 'security/detect-eval-with-expression: error' `
    --rule 'security/detect-non-literal-regexp: warn' `
    --rule 'security/detect-object-injection: warn' `
    native-host/host.js content.js background.js 2>&1 |
    Tee-Object -FilePath (Join-Path $out "eslint-security-$stamp.log") | Select-Object -Last 20
} else {
  Note 'eslint-security: MISSING (npm i -D eslint-plugin-security)'
}
& npm audit --json 2>$null | Out-File -Encoding utf8 (Join-Path $out "npm-audit-$stamp.json")
Pop-Location

if (Get-Command pip-audit -ErrorAction SilentlyContinue) {
  Note 'pip-audit: run (no requirements file in native-host; interpreter audit)'
  & pip-audit --progress-spinner off 2>&1 | Tee-Object -FilePath (Join-Path $out "pip-audit-$stamp.log") | Select-Object -Last 10
} else {
  Note 'pip-audit: MISSING (pip install pip-audit)'
}

Note "done: $out"
Write-Host "reports: $out"
