#requires -Version 5
<#
.SYNOPSIS
    Apply or verify the RT-003 DACLs on the native-host executable files.

.DESCRIPTION
    git does not carry filesystem ACLs. A fresh clone inherits the share's
    default DACL (Authenticated Users: Modify), so RT-003 silently returns:
    every local account can rewrite the host scripts the browser spawns with
    operator privileges. Run this after cloning to re-tighten the host files and
    shared normalizer, or pass -Verify to confirm the tightening held.

    This is the committed, re-runnable form of the icacls line documented in
    AGENTS.md:
      icacls <file> /inheritance:r /grant:r "<owner>:F" "SYSTEM:F" "Administrators:F"

    It covers the RT-003 native-host files, their shared normalizer, the applier
    keys/, and tools/wvdump/out (RT-005 device credentials). The download root
    (RT-004) is managed separately.

.PARAMETER Verify
    Re-read each file's DACL and report PASS/FAIL instead of applying. Exits
    non-zero if any file still carries a broad or inherited grant.

.PARAMETER Owner
    Account to grant FullControl. Defaults to the current user
    (DOMAIN\user); on this host that is WHITEDEVIL\anon3.

.EXAMPLE
    .\setup-acls.ps1
    .\setup-acls.ps1 -Verify
#>
param(
    [switch]$Verify,
    [string]$Owner = "$env:USERDOMAIN\$env:USERNAME"
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }

$Files = @(
    'native-host\host.js',
    'lib\host-normalizer.js',
    'native-host\bypass.py',
    'native-host\widevine.py',
    'native-host\convert_gif.py',
    'native-host\com.ablierated.media_downloader.bat',
    # The applier is itself a no-op if a local account can edit it.
    'setup-acls.ps1',
    # RT-005: keys/ holds the device blobs and the signing key. The live
    # copy was tightened by hand; without this a fresh clone leaves it broad.
    'keys',
    # wvdump's out/ holds a full device-credential set (private_key.pem,
    # client_id.bin, device_rsa_key.bin, license_request.bin) for whatever
    # emulator/device it last dumped. Gitignored, so a fresh clone lacks it
    # (skipped as MISSING); here it stays tight, and new dumps inherit it.
    'tools\wvdump\out'
)

$failures = 0

foreach ($rel in $Files) {
    $path = Join-Path $root $rel
    if (-not (Test-Path -LiteralPath $path)) {
        Write-Host ("MISSING  {0}" -f $rel) -ForegroundColor Yellow
        continue
    }

    if ($Verify) {
        $out = (& icacls $path 2>&1 | Out-String)
        $broad     = ($out -match 'Authenticated Users') -or ($out -match 'BUILTIN\\Users')
        $inherited = ($out -match '\(I\)')
        $hasOwner  = ($out -match [regex]::Escape($Owner))
        if ($broad -or $inherited -or (-not $hasOwner)) {
            Write-Host ("FAIL     {0}" -f $rel) -ForegroundColor Red
            if ($broad)     { Write-Host '           broad grant present (Authenticated Users / Users)' }
            if ($inherited) { Write-Host '           inherited ACE remains -- re-run without -Verify to re-apply' }
            if (-not $hasOwner) { Write-Host ("           owner grant missing: {0}" -f $Owner) }
            $failures++
        }
        else {
            Write-Host ("PASS     {0}" -f $rel) -ForegroundColor Green
        }
    }
    else {
        & icacls $path /inheritance:r /grant:r "${Owner}:F" "SYSTEM:F" "Administrators:F" | Out-Null
        Write-Host ("applied  {0}" -f $rel) -ForegroundColor Green
    }
}

if ($Verify) {
    if ($failures -gt 0) {
        Write-Host ("`n{0} file(s) FAILED verification -- RT-003 is not held." -f $failures) -ForegroundColor Red
        exit 1
    }
    Write-Host "`nAll files PASS verification." -ForegroundColor Green
    exit 0
}

Write-Host "`nACLs applied to the native-host files, the applier, keys/ and tools/wvdump/out. Run with -Verify to confirm."
exit 0