# opencode-session-handoff

OpenCode V2 server plugin that watches a session's estimated context fill, warns before it fills, writes a structured local handoff, archives the session only with explicit confirmation, and ships a **Desktop `/rotate` wizard**: a modal dialog that rotates the session step by step (handoff, replacement, repoint references, archive) while the agent writes only the handoff text.

Tested against OpenCode 2.6.7 V2 plugin contracts and re-verified on 2.7.0 (wizard RPC, no server `/rotate` command, and that the server accepts the plugin's event subscriptions). Context fill is an **estimate**: the request payload (system, messages, tool schemas) is scaled by what the provider actually counted for earlier requests and floored at the provider's last prompt count. It is not an exact tokenizer.

## What it does

- **Context sentinel:** `ctx.session.hook("context")` estimates tokens (default `charsPerToken: 4`) and compares them with the model's context limit from `ctx.model.list({types:["chat"]})` (cached). At `warnAt` (default 0.75) and `criticalAt` (default 0.90) it injects a one-time session instruction warning — via `session.instructions.entry.put` — without sending a prompt or waking a turn. It clears the instruction with hysteresis (`warnAt - 0.05`), on model change, when the limit is unknown, or when the context shrank. **How the estimate is combined:** provider prompt tokens from `session.step.ended` (`input` + cache read + cache write; cache counts are optional) are compared with the payload estimate of the same request, and the ratio becomes a smoothed *calibration* (clamped to ×0.5–×5) that scales later payload estimates — a JSON-heavy prompt typically runs 10–30% above a `chars/4` estimate. The reported size is the larger of the scaled estimate and the provider's last count. A model change drops the old count and calibration (new tokenizer, new limit); `session.compaction.ended` (the name OpenCode 2.7.0 emits), or a payload below 60% of the previous request, drops the stale count so a compacted session is not held at its old level.
- **`session_handoff_write` tool:** validates structured fields (`goal`, `state`, `decisions`, `evidence`, `open_questions`, `next_steps`), redacts secrets before writing, and saves Markdown under `outDir` named `<UTC-date>-<UTC-time to the millisecond>Z-<session-alias>-handoff.md`. Two writes in the same millisecond get distinct names, a new `outDir` is created with mode 700, and the file is read back (exists, non-empty) before the tool reports success.
- **`session_handoff_status` tool:** reports estimated tokens, limit, ratio, thresholds, notification state, the last handoff and a rotation recommendation (`none`/`handoff-now`/`rotate-now`/`unknown-limit`/`exempt`), and explains the number: the raw payload estimate, the calibration, which source won (`payload`, `calibrated` or `provider`), how many provider steps were heard, when the last request was measured, and why a limit is unknown (model not listed, or the model list unreadable). The handoff line gives path, size, age and whether it can still carry a rotation; a handoff written before a server restart is found again on disk (newest file whose name carries the session's alias and whose header names the session).
- **`session_rotate` tool:** requires `confirm: true` and a handoff file inside `outDir`. The file is read back before anything is archived: it must exist, hold text, name this session, and be no older than `maxHandoffAgeMs` (a stale, empty, foreign or missing handoff is refused with the reason). A session that is already archived is reported as such without changes (idempotent). With `archive: false` it returns a rotation plan only. Otherwise it removes its own warning instruction, archives this session (`ctx.session.update({ archived: true })`), verifies the archived timestamp, and lists the automations that pointed at the session for manual retargeting — id, name and directory when the server reports them (or says the list could not be read). **It never retargets automations**: OpenCode 2.6.7's plugin API exposes `create`/`list`/`delete` for automations; the server HTTP API has `PATCH /api/experimental/automation/{id}`, so retarget via the server/UI after verifying the target.
- **Wizard RPC (`opencode.session-handoff`):** registered with `ctx.rpc.register` for the Desktop half. `status({sessionID})` returns the structured view (context level/ratio, model, agent, directory, whether the session is idle — an `idle` timestamp not older than the last `busy` start, since 2.7.0 keeps `busy` after a run — the last handoff with path, age and usability, the automations pointing at the session) plus the `session_handoff_status` text; `policy({target, handoffPath, sessionID})` returns the two prompts of a rotation from `src/policy.ts` (the handoff prompt, and the replacement's first prompt filled once the handoff path is known) with the server's `now`; `rotate({sessionID, confirm, handoffPath})` runs the same gate and archive as the `session_rotate` tool for an explicit session id and returns its result. The RPC is the single source of the prompt text: the GUI keeps no copy.
- **`/rotate [target model]` (Desktop GUI plugin, `gui/`):** a local slash command and palette command ("Session: Rotate to a new session") that opens a modal dialog for the routed session. **The dialog does the mechanical steps itself, each behind its own button, enabled when the previous step succeeded**; the agent writes only the handoff. Overview: session title, agent, model, directory, context level/ratio, last handoff (path, age, usable), the automations whose target is this session, a target-model picker (chat models for the directory, default = current model, the slash argument preselected, an unknown one shown as an error) and the new session's title. Steps: **1 Handoff** — posts the server's handoff prompt (`delivery: "queue"`), polls the RPC every 2 s until a usable handoff written after the click exists ("after the click" is judged on the server's clock, which the policy RPC returns as `now`, so a Desktop clock that drifts cannot reject a fresh handoff; 10-minute timeout with Retry; a session idle for 15 s after the ask without a handoff ends the wait with Retry; a fresh handoff from the last 30 minutes can be accepted instead); **2 Replacement** — `POST /api/session` with the title, directory, agent, chosen model and `metadata["opencode.session-handoff"] = {rotatedFrom, handoff, at}`, sends the server's first prompt, polls `GET /api/session/{id}/message` until an assistant item has text (2.7.0 answers `{cursor, data}` with items told apart by `type`: assistant `content[]` text parts, user text, idle `outcome`; an assistant `error`, a failed/interrupted idle outcome or a failed session outcome is reported as the error finish); **3 Repoint** — re-fetches automations, `PATCH /api/experimental/automation/{id}` with the full `action` where `to.session` is the new id and every old id inside `prompt` is replaced, reads each back and verifies (per automation: id, name, what changed, verified or why not); **4 Archive** — two clicks, marks the old session's `metadata["opencode.session-handoff"].rotatedTo`, then RPC `rotate` (the gate runs again there). **The archive stays blocked while any automation still points at the old session** (a failed or unverified PATCH): the dialog names them and offers Retry for step 3. Progress lives in a session-scoped store, so the dialog can be closed and reopened mid-way. **What it does not do:** no step runs without its button, the archive never runs before the replacement answered and every reference was repointed and verified, no archive happens through a bare `PATCH` (no RPC → no archive, and the dialog says so), session ids inside documents, notes and other sessions' instructions are listed as a reminder, not edited.


## Configuration

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/session-handoff",
      "options": {
        "warnAt": 0.75,
        "criticalAt": 0.9,
        "charsPerToken": 4,
        "outDir": "/path/to/handoffs",
        "notify": true,
        "exemptAgents": ["explore"]
      }
    }
  ]
}
```

| Option | Meaning |
| --- | --- |
| `warnAt`, `criticalAt` | Ratios in (0,1] with `warnAt < criticalAt` (defaults 0.75/0.90). |
| `charsPerToken` | Estimator divisor (default 4). |
| `outDir` | Handoff directory (absolute or `~/...`; default `~/.local/state/opencode/handoffs`). |
| `notify` | Inject/clear the warning instruction (default true). |
| `exemptAgents` | Agent ids never measured or warned. |
| `maxFieldChars`, `maxItems` | Caps per handoff field item/number (defaults 4000/50). |
| `limitCacheMs` | Model-limit cache TTL (default 300000). |
| `maxHandoffAgeMs` | How old a handoff may be when a rotation relies on it (default 86400000 = 24 h; `0` turns the age check off). |
| `log` | Optional logger function for tests/embedding. |

Options are validated strictly; unknown options or bad values fail plugin setup.

## Install and verify

1. Copy `index.ts`, `src/` and `package.json` into a plugin directory outside auto-discovery, e.g. `~/.config/opencode/local-plugins/session-handoff/`, and always update them together: they are one unit, and a newer `index.ts` over an older `src/` fails to load (`Export named '…' not found`) (do not put it under auto-discovered `plugins/` while also adding a config entry: that loads the same id twice).
2. Add the plugin entry `{"package": "./local-plugins/session-handoff", "options": {...}}` to global `opencode.json(c)` and reload. Confirm `GET /api/plugin?location[directory]=<dir>` lists `opencode.session-handoff` active with no failed record for it, that `POST /api/rpc/opencode.session-handoff/policy` (body `{"input": {}}`) answers `handoffPrompt`, and that `GET /api/command` lists **no** `rotate` (a server command would shadow the Desktop wizard).
3. **Desktop wizard:** run `scripts/install-unix.sh [ref]` on Linux or macOS, or `scripts/install-windows.ps1 -Ref main` on Windows. Both download the three GUI files from the public repository into the folder Desktop scans beside its data directory: `~/.local/share/rune-opencode/plugins/opencode-session-handoff` on Linux, `~/Library/Application Support/rune-opencode/plugins/opencode-session-handoff` on macOS, `%APPDATA%\rune-opencode\plugins\opencode-session-handoff` on Windows. Or copy `gui/plugin.toml`, `gui/init.js` and `gui/rotate.js` there by hand. Restart Desktop and choose **Enable** when it asks for `server-write` and `server-rpc`. Then type `/rotate` (or `/rotate provider/model`) in a session, or run "Session: Rotate to a new session" from the palette.
4. In a session near a threshold, check `session_handoff_status`; call `session_handoff_write` with your fields; then `session_rotate` with `confirm: true` (or `archive: false` first to preview the plan). In Desktop, `/rotate` walks through the same steps in a dialog.

Handoff files are local durable notes intended for the next session/operator; they are written atomically (temp file + rename) with mode 600 into a mode-700 directory, unique to the millisecond (a collision steps the name forward), read back before success is reported, and contain the session id/directory and redacted fields. Never put raw credentials in them; redaction covers common tokens/passwords/env dumps/headers/query secrets, webhook addresses (Slack, Discord) and `curl -u user:password` pairs, but is a safety net, not a guarantee. Redaction is idempotent: a placeholder is never re-expanded, so re-redacting a handoff changes nothing. A label directly after `?` or `&` is treated as a query parameter (judged by value length), so `…?api_key=name` in prose survives. After a label followed by `:` or `=` it removes the rest of the line; inside a sentence it removes only a token that looks like a secret, so ordinary prose stays. A write that fails returns a refusal naming the error code (`EACCES`, `ENOTDIR`), never a path, and leaves no temporary file. The tool does not send prompts, credentials or network requests.

**Hot reload limit (observed on 2.6.7 and 2.7.0):** the server reloads a plugin when its files change, but only the entry file is re-imported fresh; modules it already imported, such as `src/*.ts`, stay cached in the server process. After changing those, each reload fails with `Export named '…' not found` while the previous instance keeps running, and `/api/command` keeps the old command list. Sync all files anyway (the next start loads them), then restart the OpenCode server when the change must take effect.

## Development

```bash
bun test                       # 46 unit/wiring tests (mock hooks/context/event stream/RPC; temp dirs for handoffs)
npm run test:gui               # node tests/test-package.mjs (manifest, schema, capabilities) && node tests/test-gui.mjs (strict mock host, fake Server, four-step happy path and refusals)
bun tests/typecheck-gui.ts --dts <opencode.d.ts> --tsc <typescript/bin/tsc>   # gui/*.js against the release's real declarations
bash eval/evaluate.sh
bash scripts/lab.sh             # tests + isolated OpenCode load check when opencode is installed (active, wizard RPC answers, no server /rotate command, no ignored event subscriptions)
```

The GUI tests carry `tests/contracts/` (allowlist generated from the v2.6.7 `opencode.d.ts` by `tests/tools/extract-contract.mjs`, plus the release's `plugin.schema.json` and its digest); refresh them when the plugin targets a newer release.

Source: `index.ts` (hook/tools/RPC wiring), `src/options.ts`, `src/estimate.ts`, `src/redact.ts`, `src/sentinel.ts`, `src/handoff.ts`, `src/rotate.ts` (gate + archive + status view), `src/policy.ts` (prompt texts), `src/types.ts`; `gui/init.js` (dialog, wiring), `gui/rotate.js` (state machine, patch planning).
