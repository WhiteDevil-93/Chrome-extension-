# Enable the tracked pre-push sanitisation hook for this clone.
# Re-run after a fresh clone; core.hooksPath is local git configuration.
git config core.hooksPath .githooks
Write-Host "pre-push sanitisation enabled: core.hooksPath=.githooks"
Write-Host "Audit: python scripts/prepush_sanitize.py --audit"
