# Adult-content mapping safety record

## Scope and method

- Metadata-only mapping of adult and adult-related onion services.
- HTML was fetched through the repo Tor daemon on `127.0.0.1:9056` using `socks5h` (remote DNS).
- Non-HTML responses were not read as media; HTML was streamed and capped. No images or videos were downloaded.
- No registrations, logins, purchases, DMs, or report submissions were made.
- The Tor control check returned `IsTor:true`; the temporary daemon was started for this task.

## Recording rules

- `adult-CSAM-signal`: metadata contains CP/child/kid/teen/pedo/underage/young/loli or related brand signals. This is a review flag, not a finding that CSAM exists.
- `adult-NCII-signal`: metadata contains rape/forced/incest/non-consensual signals. Consent and context require human review.
- `adult-age-review-signal`: age-related wording plus adult context; ambiguous and requires review.
- `adult-age-ambiguous`: age wording without enough adult context; review only.
- `adult-related-platform`: directory, general platform, news, chat, marketplace, or other service linked to adult material; not itself classified as adult content.
- `adult-unverified`: insufficient own-title/label evidence or no response; review only.
- `support-not-adult-content`: support/prevention service, not an adult-content service.

## Terms requested

`cp`, `petite`, `fresh`, and `kitten` were added to the metadata classifier. See `TERM_INDEX.md` for exact candidate counts and examples. A term match is not proof of age or illegality; `fresh` is especially prone to ordinary directory wording.

## Reporting

`REPORTING_CANDIDATES.md` contains high-priority and additional review candidates. No legal determination was made and no external report was submitted. A human should review the service/content and use the appropriate authority or platform reporting channel.

## Limits

This is a discovered inventory, not a claim to enumerate every adult service on Tor. JavaScript challenges, login walls, and offline services can hide content. Titles and directory labels can be misleading; media review is required before reporting.
