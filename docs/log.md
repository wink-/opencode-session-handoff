# Documentation Update Log

## 2026-12-30
* **Update**: Estimate quality: provider prompt counts now calibrate the payload estimate (smoothed, clamped) as well as flooring it; `session.compacted`, a payload below 60% of the previous request, and a model change drop the stale count; a step without cache counts is still heard; one unserializable message no longer blanks the estimate. Status explains source, calibration, steps, last request and why a limit is unknown.
* **Update**: Handoff usability: writes create a mode-700 `outDir`, step past same-millisecond name collisions and read the file back; status reports handoff size, age and usability and finds a handoff again after a restart; rotation refuses a missing, empty, stale (`maxHandoffAgeMs`, default 24 h) or foreign handoff, is idempotent for an archived session, removes its warning, and lists automations with name and directory.
* **Update**: Redaction adds Slack/Discord webhook addresses, `curl -u`/`--user` pairs, signed query parameters (`X-Amz-Signature`, `client_secret`, `api_key`, …) and `*_signing_key`/`encryption_key`/`license_key`/`ssh_key` labels; placeholders are never re-expanded (idempotent) and a query parameter in prose is left alone; 43 tests.

## 2026-12-26
* **Creation**: Built opencode-session-handoff: context sentinel, redacted handoff writer, status and confirmed rotation tools, 23 tests and docs.
* **Update**: Hardened review fixes: broader secret redaction (env labels, server password, cookies, query signatures, extra token shapes), atomic mode-600 uniquely named handoffs, automation-list error reporting, event cleanup, 25 tests.
* **Update**: Added isolated-load script and 26th test (unique atomic handoff names, mode 600); docs updated.
* **Update**: Recheck follow-up: redaction keeps ordinary prose (rest of line only after `:` or `=`, a secret-like token in sentences, query values of twelve characters or more, a nothing-value left alone); a failed write returns a refusal with the error code, names no path and removes its temporary file; 30 tests.
