# opencode-session-handoff

OpenCode V2 server plugin that watches a session's estimated context fill, warns before it fills, writes a structured local handoff, archives the session only with explicit confirmation, and adds a `/rotate` command that asks the agent to run that rotation policy.

Tested against OpenCode 2.6.7 V2 plugin contracts and re-verified on 2.7.0 (`/rotate` wiring, and that the server accepts the plugin's event subscriptions). Context fill is an **estimate**: the request payload (system, messages, tool schemas) is scaled by what the provider actually counted for earlier requests and floored at the provider's last prompt count. It is not an exact tokenizer.

## What it does

- **Context sentinel:** `ctx.session.hook("context")` estimates tokens (default `charsPerToken: 4`) and compares them with the model's context limit from `ctx.model.list({types:["chat"]})` (cached). At `warnAt` (default 0.75) and `criticalAt` (default 0.90) it injects a one-time session instruction warning — via `session.instructions.entry.put` — without sending a prompt or waking a turn. It clears the instruction with hysteresis (`warnAt - 0.05`), on model change, when the limit is unknown, or when the context shrank. **How the estimate is combined:** provider prompt tokens from `session.step.ended` (`input` + cache read + cache write; cache counts are optional) are compared with the payload estimate of the same request, and the ratio becomes a smoothed *calibration* (clamped to ×0.5–×5) that scales later payload estimates — a JSON-heavy prompt typically runs 10–30% above a `chars/4` estimate. The reported size is the larger of the scaled estimate and the provider's last count. A model change drops the old count and calibration (new tokenizer, new limit); `session.compaction.ended` (the name OpenCode 2.7.0 emits), or a payload below 60% of the previous request, drops the stale count so a compacted session is not held at its old level.
- **`session_handoff_write` tool:** validates structured fields (`goal`, `state`, `decisions`, `evidence`, `open_questions`, `next_steps`), redacts secrets before writing, and saves Markdown under `outDir` named `<UTC-date>-<UTC-time to the millisecond>Z-<session-alias>-handoff.md`. Two writes in the same millisecond get distinct names, a new `outDir` is created with mode 700, and the file is read back (exists, non-empty) before the tool reports success.
- **`session_handoff_status` tool:** reports estimated tokens, limit, ratio, thresholds, notification state, the last handoff and a rotation recommendation (`none`/`handoff-now`/`rotate-now`/`unknown-limit`/`exempt`), and explains the number: the raw payload estimate, the calibration, which source won (`payload`, `calibrated` or `provider`), how many provider steps were heard, when the last request was measured, and why a limit is unknown (model not listed, or the model list unreadable). The handoff line gives path, size, age and whether it can still carry a rotation; a handoff written before a server restart is found again on disk (newest file whose name carries the session's alias and whose header names the session).
- **`session_rotate` tool:** requires `confirm: true` and a handoff file inside `outDir`. The file is read back before anything is archived: it must exist, hold text, name this session, and be no older than `maxHandoffAgeMs` (a stale, empty, foreign or missing handoff is refused with the reason). A session that is already archived is reported as such without changes (idempotent). With `archive: false` it returns a rotation plan only. Otherwise it removes its own warning instruction, archives this session (`ctx.session.update({ archived: true })`), verifies the archived timestamp, and lists the automations that pointed at the session for manual retargeting — id, name and directory when the server reports them (or says the list could not be read). **It never retargets automations**: OpenCode 2.6.7's plugin API exposes `create`/`list`/`delete` for automations; the server HTTP API has `PATCH /api/experimental/automation/{id}`, so retarget via the server/UI after verifying the target.
- **`/rotate [target model]` command:** registered through `ctx.command.transform`. The server hands its `execute` `{ sessionID, prompt: { text }, delivery }` (2.7.0; `delivery` defaults to `steer`) and the command calls `ctx.session.prompt` with the rotation policy as the text, keeping the session and the delivery. That policy: check `session_handoff_status` and write a handoff if needed; create a fresh replacement session for the same agent with the target model; retarget every reference to the old session (automation targets, session ids quoted inside automation prompts, worker report targets, the session map); then archive through `session_rotate`. The command rotates nothing by itself: the agent performs the steps and the archive stays behind `session_rotate`'s `confirm: true` plus a usable handoff.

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
2. Add the plugin entry `{"package": "./local-plugins/session-handoff", "options": {...}}` to global `opencode.json(c)` and reload. Confirm `GET /api/plugin?location[directory]=<dir>` lists `opencode.session-handoff` active with no failed record for it, and `GET /api/command?location[directory]=<dir>` lists `rotate`.
3. In a session near a threshold, check `session_handoff_status`; call `session_handoff_write` with your fields; then `session_rotate` with `confirm: true` (or `archive: false` first to preview the plan).

Handoff files are local durable notes intended for the next session/operator; they are written atomically (temp file + rename) with mode 600 into a mode-700 directory, unique to the millisecond (a collision steps the name forward), read back before success is reported, and contain the session id/directory and redacted fields. Never put raw credentials in them; redaction covers common tokens/passwords/env dumps/headers/query secrets, webhook addresses (Slack, Discord) and `curl -u user:password` pairs, but is a safety net, not a guarantee. Redaction is idempotent: a placeholder is never re-expanded, so re-redacting a handoff changes nothing. A label directly after `?` or `&` is treated as a query parameter (judged by value length), so `…?api_key=name` in prose survives. After a label followed by `:` or `=` it removes the rest of the line; inside a sentence it removes only a token that looks like a secret, so ordinary prose stays. A write that fails returns a refusal naming the error code (`EACCES`, `ENOTDIR`), never a path, and leaves no temporary file. The tool does not send prompts, credentials or network requests.

**Hot reload limit (observed on 2.6.7 and 2.7.0):** the server reloads a plugin when its files change, but only the entry file is re-imported fresh; modules it already imported, such as `src/*.ts`, stay cached in the server process. After changing those, each reload fails with `Export named '…' not found` while the previous instance keeps running, and `/api/command` keeps the old command list. Sync all files anyway (the next start loads them), then restart the OpenCode server when the change must take effect.

## Development

```bash
bun test          # 44 unit/wiring tests (mock hooks/context/event stream/command; temp dirs for handoffs)
bash eval/evaluate.sh
bash scripts/lab.sh   # tests + isolated OpenCode load check when opencode is installed (active, /rotate listed, no ignored event subscriptions)
```

Source: `index.ts` (hook/tools wiring), `src/options.ts`, `src/estimate.ts`, `src/redact.ts`, `src/sentinel.ts`, `src/handoff.ts`, `src/types.ts`.
