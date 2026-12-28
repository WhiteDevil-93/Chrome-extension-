# Static security audit

`scripts/static_audit.ps1` is a coverage gate, not a synonym for “no vulnerabilities.” Its exit contract is:

| Code | Meaning |
|---|---|
| 0 | **CLEAN** — every scanner ran and reported zero findings/errors. |
| 1 | **FINDINGS** — every scanner ran; one or more findings need review. |
| 2 | **INCONCLUSIVE** — a scanner is missing, failed, or timed out. |

Run it with direct tool paths when Git Bash/MSYS would rewrite a Windows drive-letter `PATH`:

```powershell
pwsh -NoProfile -File scripts/static_audit.ps1 `
  -SemgrepPath 'E:\ablierated-collection\redteam\scratch\downloader-fix-work\sast-venv\Scripts\semgrep.exe' `
  -PipAuditPath 'A:\ablierated-media-downloader\hub\.venv\Scripts\pip-audit.exe'
```

The pip-audit result applies to the interpreter that owns the executable, not to every Python installation on the machine. Reports are timestamped under ignored `scripts/sast/`.

## Measured 2026-12-27 run

Command log: `E:/ablierated-collection/redteam/scratch/downloader-fix-work/phase9-static-policy.log`; summary: `scripts/sast/summary-20261227T151617.txt`.

- Semgrep 1.190.0: **40 findings, 0 scan errors** after raising the per-rule timeout to 60 seconds. These comprise 28 path-traversal warnings in `native-host/host.js`, plus 8 non-literal-regexp warnings and 4 unsafe-formatstring info findings in generated `background.js`. They are review candidates, not 40 proven exploits. The native confinement controls in D26/D27 are positive controls for their tested entry points, not a blanket proof for every Semgrep flow.
- eslint-plugin-security 3.0.1: **197 warnings, 0 errors**. Generic object-injection and related sinks still require code review.
- npm audit: **0 vulnerabilities** after `npm audit fix` updated five transitive packages. The earlier critical `cross-spawn` and moderate `semver` findings were transitive and had fixes available.
- Hub-venv pip-audit 2.10.1: **1 finding**, Pillow 13.0.0 / CVE-2026-137940; pip-audit listed no fix version. The advisory concerns `ImageMath` divide/modulo with `INT32_MIN` and `-1` on a crafted mode-`I` TIFF. The shipped converter uses `Image.open`/`ImageSequence`, not `ImageMath` (`native-host/convert_gif.py:1-31`).

The Pillow control used the advisory-shaped input in separate processes: the actual `native-host/convert_gif.py` returned **rc0**, `{"success": true, "frames": 1}`, and created the GIF; the direct `ImageMath` modulo control returned **rc3221225621**. This proves the shipped conversion path handled that input while the affected operation failed on this runtime. It does not prove every Pillow operation or every crafted image safe.

The original audit's 105 pip findings were in the host Python environment, not a project requirements audit. They must not be added to this hub-venv count or described as 105 downloader-package vulnerabilities.
