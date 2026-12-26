# opencode-session-handoff

OpenCode V2 server plugin that watches a session's estimated context fill, warns before it fills, writes a structured local handoff, and archives the session only with explicit confirmation.

Tested against OpenCode 2.6.7 V2 plugin contracts. Context fill is an **estimate** from the request payload (system, messages, tool schemas) and the provider's last reported prompt token count; it is not an exact tokenizer.

## What it does

- **Context sentinel:** `ctx.session.hook("context")` estimates tokens (default `charsPerToken: 4`) and compares them with the model's context limit from `ctx.model.list({types:["chat"]})` (cached). At `warnAt` (default 0.75) and `criticalAt` (default 0.90) it injects a one-time session instruction warning — via `session.instructions.entry.put` — without sending a prompt or waking a turn. It clears the instruction with hysteresis (`warnAt - 0.05`), on model change, or when the limit is unknown. Provider-reported prompt tokens from `session.step.ended` events are folded in when available.
- **`session_handoff_write` tool:** validates structured fields (`goal`, `state`, `decisions`, `evidence`, `open_questions`, `next_steps`), redacts secrets before writing, and saves Markdown under `outDir` named `<UTC-date>-<UTC-time to the millisecond>Z-<session-alias>-handoff.md`.
- **`session_handoff_status` tool:** reports estimated tokens, limit, ratio, thresholds, notification state, last handoff path and a rotation recommendation (`none`/`handoff-now`/`rotate-now`/`unknown-limit`/`exempt`).
- **`session_rotate` tool:** requires `confirm: true` and a handoff file inside `outDir`. With `archive: false` it returns a rotation plan only. Otherwise it archives this session (`ctx.session.update({ archived: true })`), verifies the archived timestamp, and lists automation IDs that pointed at the session for manual retargeting (or says the list could not be read). **It never retargets automations**: OpenCode 2.6.7's plugin API exposes `create`/`list`/`delete` for automations; the server HTTP API has `PATCH /api/experimental/automation/{id}`, so retarget via the server/UI after verifying the target.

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
| `log` | Optional logger function for tests/embedding. |

Options are validated strictly; unknown options or bad values fail plugin setup.

## Install and verify

1. Copy `index.ts` and `src/` into a plugin directory outside auto-discovery, e.g. `~/.config/opencode/oracle-plugins/session-handoff/` (do not put it under auto-discovered `plugins/` while also adding a config entry: that loads the same id twice).
2. Add the plugin entry `{"package": "./oracle-plugins/session-handoff", "options": {...}}` to global `opencode.json(c)` and reload. Confirm `GET /api/plugin?location[directory]=<dir>` lists `opencode.session-handoff` active.
3. In a session near a threshold, check `session_handoff_status`; call `session_handoff_write` with your fields; then `session_rotate` with `confirm: true` (or `archive: false` first to preview the plan).

Handoff files are local durable notes intended for the next session/operator; they are written atomically (temp file + rename) with mode 600, unique to the millisecond, and contain the session id/directory and redacted fields. Never put raw credentials in them; redaction covers common tokens/passwords/env dumps/headers/query secrets but is a safety net, not a guarantee. After a label followed by `:` or `=` it removes the rest of the line; inside a sentence it removes only a token that looks like a secret, so ordinary prose stays. A write that fails returns a refusal naming the error code (`EACCES`, `ENOTDIR`), never a path, and leaves no temporary file. The tool does not send prompts, credentials or network requests.

## Development

```bash
bun test          # 30 unit/wiring tests (mock hooks/context; temp dirs for handoffs)
bash eval/evaluate.sh
bash scripts/lab.sh   # tests + isolated OpenCode 2.6.7 load check when opencode is installed
```

Source: `index.ts` (hook/tools wiring), `src/options.ts`, `src/estimate.ts`, `src/redact.ts`, `src/sentinel.ts`, `src/handoff.ts`, `src/types.ts`.
