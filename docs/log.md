# Documentation Update Log

## 2026-12-26
* **Creation**: Built opencode-session-handoff: context sentinel, redacted handoff writer, status and confirmed rotation tools, 23 tests and docs.
* **Update**: Hardened review fixes: broader secret redaction (env labels, server password, cookies, query signatures, extra token shapes), atomic mode-600 uniquely named handoffs, automation-list error reporting, event cleanup, 25 tests.
* **Update**: Added isolated-load script and 26th test (unique atomic handoff names, mode 600); docs updated.
* **Update**: Recheck follow-up: redaction keeps ordinary prose (rest of line only after `:` or `=`, a secret-like token in sentences, query values of twelve characters or more, a nothing-value left alone); a failed write returns a refusal with the error code, names no path and removes its temporary file; 30 tests.
