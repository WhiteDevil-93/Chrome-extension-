# Documentation map

## Maintained references

- `architecture.md` — component and download-lane map.
- `operator-workflow.md` — daily operating and failure-remedy workflow.
- `HOW_TO.md` — installation, ACL/grant setup, build and verification commands.
- `RT_FINDINGS.md` — engagement finding dispositions and source pointers.

## Historical reports

These documents record a particular investigation or integration state. Use the
maintained references above for current behavior.

- `INTEGRATION_AUDIT.md` — historical integration audit.
- `WHY_TESTS_PASS_WHILE_THE_REPO_FAILS.md` — historical verification incident analysis.
- `PAID_MEDIA_ACCESS_REPORT.md` — historical paid-media access investigation; source material for the task guide.
- `PORN_SITE_BARRIERS.md` — historical site-barrier survey.
- `HANDOFF-goonvault.md` — historical handoff.
- `integration.md` — superseded by `architecture.md` and `operator-workflow.md`.

HTML renderings beside these Markdown files are generated reading aids; edit the
Markdown source, then run `npm run docs:html`. `tests/docs-html.test.js` fails on
stale output.
