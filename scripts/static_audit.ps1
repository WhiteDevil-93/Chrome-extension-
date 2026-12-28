#requires -Version 7
<#
  Static analysis over the downloader's privilege surface (RT-2026-014, F1 class:
  URL normalization). Read-only; reports land in scripts\sast\, which is ignored.

  Exit policy (deliberately not "rc0 means clean"):
    0 CLEAN        every scanner ran and reported zero findings/errors
    1 FINDINGS     every scanner ran; one or more findings need review
    2 INCONCLUSIVE a scanner is missing, failed, or timed out

  SemgrepPath and PipAuditPath accept direct executable paths. This avoids
  Git Bash/MSYS rewriting a Windows drive-letter PATH before PowerShell starts.
#>
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$SemgrepPath = "",
  [string]$PipAuditPath = ""
)

$ErrorActionPreference = 'Continue'
$inconclusive = $false
$findings = 0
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
Note 'policy: 0=CLEAN; 1=FINDINGS; 2=INCONCLUSIVE'

$semgrepCommand = if ($SemgrepPath) { $SemgrepPath } elseif (Get-Command semgrep -ErrorAction SilentlyContinue) { (Get-Command semgrep).Source } else { $null }
if ($semgrepCommand) {
  $semgrepJson = Join-Path $out "semgrep-$stamp.json"
  $semgrepLog = Join-Path $out "semgrep-$stamp.log"
  Note "semgrep: run ($semgrepCommand)"
  & $semgrepCommand scan --config auto --timeout 60 --json --output $semgrepJson @targets 2>&1 |
    Select-Object -Last 20 | Tee-Object -FilePath $semgrepLog
  $semgrepExit = $LASTEXITCODE
  if ($semgrepExit -ne 0) {
    Note "semgrep: scanner exit $semgrepExit"
    $inconclusive = $true
  }
  if (Test-Path $semgrepJson) {
    $report = Get-Content -Raw -Path $semgrepJson | ConvertFrom-Json
    $resultCount = @($report.results | Where-Object { $_ }).Count
    $errorCount = @($report.errors | Where-Object { $_ }).Count
    Note "semgrep: $resultCount findings; $errorCount scan errors"
    $findings += $resultCount
    if ($errorCount -gt 0) { $inconclusive = $true }
  } else {
    Note 'semgrep: no JSON report'
    $inconclusive = $true
  }
} else {
  Note 'semgrep: MISSING (pip install semgrep, or pass -SemgrepPath)'
  $inconclusive = $true
}

Push-Location $Repo
if (Test-Path 'node_modules\eslint-plugin-security') {
  $eslintLog = Join-Path $out "eslint-security-$stamp.log"
  Note 'eslint-security: run'
  & npx eslint --no-eslintrc --parser-options ecmaVersion:2023 --plugin security `
    --rule 'security/detect-eval-with-expression: error' `
    --rule 'security/detect-non-literal-regexp: warn' `
    --rule 'security/detect-object-injection: warn' `
    native-host/host.js content.js background.js 2>&1 |
    Tee-Object -FilePath $eslintLog | Select-Object -Last 20
  $eslintExit = $LASTEXITCODE
  $eslintText = Get-Content -Raw -Path $eslintLog
  $problemMatch = [regex]::Match($eslintText, '(?m)(\d+) problems? \(')
  $problemCount = if ($problemMatch.Success) { [int]$problemMatch.Groups[1].Value } else { 0 }
  Note "eslint-security: exit $eslintExit; $problemCount findings"
  $findings += $problemCount
  if ($eslintExit -gt 1 -or ($eslintExit -eq 1 -and $problemCount -eq 0)) { $inconclusive = $true }
} else {
  Note 'eslint-security: MISSING (npm i -D eslint-plugin-security)'
  $inconclusive = $true
}

$npmJson = Join-Path $out "npm-audit-$stamp.json"
$npmOutput = & npm audit --json 2>$null
$npmExit = $LASTEXITCODE
$npmOutput | Out-File -Encoding utf8 $npmJson
try {
  $npmReport = $npmOutput | Out-String | ConvertFrom-Json
  $npmCount = [int]$npmReport.metadata.vulnerabilities.total
  Note "npm audit: exit $npmExit; $npmCount vulnerabilities"
  $findings += $npmCount
  if ($npmExit -gt 1) { $inconclusive = $true }
} catch {
  Note "npm audit: invalid JSON/exit $npmExit"
  $inconclusive = $true
}
Pop-Location

$pipAuditCommand = if ($PipAuditPath) { $PipAuditPath } elseif (Get-Command pip-audit -ErrorAction SilentlyContinue) { (Get-Command pip-audit).Source } else { $null }
if ($pipAuditCommand) {
  $pipLog = Join-Path $out "pip-audit-$stamp.log"
  Note "pip-audit: run ($pipAuditCommand; that interpreter's environment)"
  & $pipAuditCommand --progress-spinner off 2>&1 | Tee-Object -FilePath $pipLog | Select-Object -Last 10
  $pipExit = $LASTEXITCODE
  $pipText = Get-Content -Raw -Path $pipLog
  $pipMatch = [regex]::Match($pipText, 'Found (\d+) known vulnerabilities?')
  $pipCount = if ($pipMatch.Success) { [int]$pipMatch.Groups[1].Value } elseif ($pipExit -eq 1) { 1 } else { 0 }
  Note "pip-audit: exit $pipExit; $pipCount vulnerabilities"
  $findings += $pipCount
  if ($pipExit -gt 1) { $inconclusive = $true }
} else {
  Note 'pip-audit: MISSING (pip install pip-audit, or pass -PipAuditPath)'
  $inconclusive = $true
}

Note "findings: $findings"
Note "done: $out"
Write-Host "reports: $out"
if ($inconclusive) {
  Note "INCONCLUSIVE: scanner coverage is incomplete; findings: $findings"
  Write-Host "INCONCLUSIVE: scanner coverage is incomplete; findings: $findings"
  exit 2
}
if ($findings -gt 0) {
  Note "FINDINGS: all scanners ran; $findings findings need review"
  Write-Host "FINDINGS: all scanners ran; $findings findings need review"
  exit 1
}
Note 'CLEAN: all scanners ran and reported zero findings/errors'
Write-Host 'CLEAN: all scanners ran and reported zero findings/errors'
exit 0
