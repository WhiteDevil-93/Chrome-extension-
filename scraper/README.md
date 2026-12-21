# scraper

Media-URL discovery: a seed URL in, a widepipe-readable acquisition manifest out.
The scraper finds what a page confesses, digs what it implies, and enumerates
what its URL grammar evidences. It never acquires — the manifest is where its
authority ends and widepipe's begins.

```
python -m scraper run <seed-url> --out <dir>
python -m scraper doctor
python -m pytest tests -q
```

## doctor

`doctor` prints the grant table, what is left to spend, session health, where
the last run stopped, the dedup index, and the toolkit the run actually rides.
The last block is the contract: it names the transport, the redactor, the
allowlist file, and whether there is any route to a `.onion` origin at all.

Machine-specific paths are this checkout's; every other line is asserted
verbatim against live `doctor` output by
`tests/test_cli.py::test_the_readme_doctor_sample_is_the_real_toolkit_block`.

```text
toolkit (widepipe)
  widepipe_version: 0.2.1
  widepipe_file: <repo>/widepipe/widepipe/__init__.py
  allowlist_default: <repo>/widepipe/targets.toml
  transport: widepipe._http.request (redirect-confined)
  socks_route: none: direct only, so .onion origins are refused
  redaction: widepipe.guardrails.redact
  manifest_parser: widepipe.manifest.parse_manifest
```

With a SOCKS route configured, the same line changes and `.onion` origins become
reachable — the route is widepipe's, and the scraper neither bypasses it nor
invents one:

```text
  socks_route: socks5://127.0.0.1:9150
```

## environment the toolkit reads

| variable | effect |
| --- | --- |
| `WIDEPIPE_SOCKS_PROXY` | SOCKS route for outbound requests, `socks5h://host:port`. Unset means direct only, and a `.onion` seed is refused before a byte leaves the machine. |
| `WIDEPIPE_ALLOW_DEV_TARGETS` | Opt in to the loopback fixture origins in `widepipe/targets.toml`. Tests set it; a production run does not. |

## Live session replay

For a player whose stream is not present in the HTML, replay browser-observed
GETs with the same confined transport and session:

```
WIDEPIPE_SOCKS_PROXY=socks5h://127.0.0.1:9055 \
python -m scraper run <seed-url> --api-records <requests.json> \
  --cookies <cookies.txt> --out <dir>
```

`--cookies` accepts Netscape or JSON cookie files for the seed host. API replay
uses the run's allowlisted transport, so `.onion` requests use the configured
SOCKS route instead of a separate direct-urllib connection.

## gates

Loopback only, per the `fixtures/` doctrine: the fixture servers play the site
archetypes (paginated gallery, signed-URL CDN, SPA state blob, infinite scroll,
soft-404 generator) and no test reaches a third party. Each module ships with a
test that fails without it — the session-leak test, the governor-bypass test,
the soft-404 learner test, the grammar test.
