---
type: System
title: "opencode-session-handoff architecture"
description: "Components, context-estimate flow, handoff redaction/writing, rotation guards and boundaries."
tags: [architecture, opencode, plugin, handoff]
status: draft
---

# Overview

`opencode-session-handoff` is an OpenCode V2 server plugin (`Plugin.define({ id: "opencode.session-handoff" })`). It registers a `context` session hook, an event subscriber, three tools (`session_handoff_write`, `session_handoff_status`, `session_rotate`) and a `/rotate` command.

## Components

| Component | Responsibility | Location |
| --- | --- | --- |
| Entry | Validates options, wires context hook/events/tools/command, logs active/cleaned state | `index.ts` |
| Options | Strict validation (thresholds, charsPerToken, outDir, notify, exempt agents, caps) | `src/options.ts` |
| Estimate | JSON char count of system/messages/tools; model-limit cache with TTL and failure retention | `src/estimate.ts` |
| Redaction | Pattern redaction for keys/tokens/passwords/URLs/private keys/cookies/query secrets: the rest of the line after a label with `:` or `=`, a secret-like token inside a sentence; counts only in summaries | `src/redact.ts` |
| Sentinel | Per-session level state, warn/critical transitions, hysteresis reset, provider prompt tokens as floor and as calibration of the payload estimate, compaction and model-change resets, recommendations | `src/sentinel.ts` |
| Handoff | Field validation, redaction, Markdown rendering, date/time/alias filename, atomic write (temp file plus rename) into a mode-700 directory with read-back, file inspection (size, age, owner session), newest-handoff lookup after a restart, refusals that name an error code and no path | `src/handoff.ts` |
| Tools | Write/status/rotate handlers; status explains estimate source, calibration, limit reason and handoff usability; rotate requires confirm + a usable handoff inside outDir, is idempotent, verifies archive, lists matching automations with names | `index.ts` |
| Command | `/rotate [target model]`: registered through `ctx.command.transform`; the server calls its `execute` with `{ sessionID, prompt: { text }, delivery }` and it calls `ctx.session.prompt` with the rotation policy as the text, keeping session and delivery | `index.ts` |

## Flow

1. On each agent-loop request, `context` estimates tokens from `system`, `messages`, `tools`. The payload estimate is scaled by a calibration: the provider's prompt count for a step (`session.step.ended`, input plus cache reads and writes) divided by the estimate of that same request, smoothed between steps and clamped to ×0.5–×5. The reported size is the larger of the scaled estimate and the provider's last count. `session.compaction.ended` (the name OpenCode 2.7.0 emits; the server ignores an unknown event name with one log line), or a payload below 60% of the previous request, drops the stale count; a model change drops count and calibration.
2. `Sentinel.observe` compares against the model context limit; emits at most one `notify` per level transition or a `clear` (below-threshold/model-changed/limit-unknown). The plugin injects/removes a session instruction (`session-handoff.sentinel`) when `notify` is true.
3. `session_handoff_write` validates required fields, caps, redacts secrets, writes Markdown to `<outDir>/<UTC-date>-<UTC-time to the millisecond>Z-<session-alias>-handoff.md` by temp file plus rename (file mode 600, directory mode 700, a same-millisecond collision steps the name forward), reads the file back, records `lastHandoffPath`, and returns path plus redaction summary. A write that fails returns a refusal naming the error code and removes the temporary file. `session_handoff_status` reads the handoff back (exists, size, age, usable) and, when nothing is on record, looks up the newest file in `outDir` whose name carries the session's alias and whose header names the session — so a restart does not lose the handoff.
4. `session_rotate` requires `confirm:true` and a handoff inside `outDir` (on record, supplied, or found on disk). The file is inspected first: missing, empty, older than `maxHandoffAgeMs`, or naming another session are refused with the reason. A session already archived is reported without changes. `archive:false` returns a plan only; otherwise it removes its warning instruction, calls `session.update({archived:true})`, re-reads `time.archived`, forgets state, appends a `## Successor` section to the handoff when the session's `opencode.session-handoff.rotatedTo` metadata names a successor (the id and the archive time in UTC; a skip — never a failure of the archive — when there is no successor, the file already names it, or the file cannot be rewritten; the result text says whether it was written), and lists the matching automations (id, name, directory) for manual retargeting.
5. `/rotate [target model]` is an instruction, not an action: the command sends the rotation policy to the session as a prompt (status, handoff, target model, fresh replacement session, retargeting every reference to the old session, then `session_rotate`). The agent performs the steps; the archive stays behind the tool's confirmation and handoff gate.

## Boundaries

- Context size is heuristic (JSON chars / `charsPerToken`, calibrated by provider prompt tokens once a step has been reported); no tokenizer or model call.
- Redaction is pattern-based best-effort, idempotent, and keeps ordinary prose: a label word inside a sentence only takes a token that looks like a secret, and a label right after `?`/`&` is a query parameter. Handoff files are local notes and may include session id/directory.
- Automation retargeting is not automated (2.6.7 exposes only create/list/delete).
- No prompts except the `/rotate` instruction the user asks for; no network calls, credentials or session deletion.
- A running server caches modules it has already imported (`src/*.ts`): a change to them takes effect at the next server start, not at the plugin reload.


## Desktop component: the `/rotate` wizard

```text
gui/init.js ──Dialog.Open──▶ rendered steps (one button each)
   │  Server.RequestAsync (server-write)        Server.RpcAsync (server-rpc)
   ▼                                                 ▼
POST /api/session/{old}/prompt  (handoff prompt)   POST /api/rpc/opencode.session-handoff/status
POST /api/session               (replacement)      POST /api/rpc/opencode.session-handoff/policy
GET  /api/session/{new}/message                    POST /api/rpc/opencode.session-handoff/rotate
PATCH /api/experimental/automation/{id}
PATCH /api/session/{old} (metadata.rotatedTo)  ──▶ index.ts ctx.rpc.register ──▶ src/rotate.ts (same gate as session_rotate)
```

- `gui/rotate.js` holds the state machine (`Wizard`) with every host call injected (`request`, `rpc`, the session store, the clock, `wait`); `gui/init.js` only wires it to `Sessions`, `Server`, `Dialog`, `Store`, `task` and renders the dialog. Progress is stored per session (`Store.SessionValue("rotate")`), so a closed dialog resumes the step it waited on.
- Flow: overview loads RPC `status` (the session's model is `provider/id#variant` when it carries a variant), `GET /api/experimental/automation` and `GET /api/model?location[directory]=…`; step 1 posts the RPC-provided handoff prompt and polls `status` (2 s; a usable handoff whose `modifiedAt` is not older than the server's `now` from the policy RPC, so the comparison stays on one clock across machines; idle for 15 s or 10 minutes → error with Retry); step 2 creates the session with rotation metadata, the chosen model including its variant (a `provider/id#variant` key is accepted when its base model is listed; the default title is `<old title> — rotated YYYY-MM-DD`, an existing dated suffix replaced) and sends the RPC-provided first prompt, polling `GET /api/session/{id}/message` (2.7.0: `{cursor, data}`, items by `type`; assistant `content[]` text) until an assistant text or an error finish (assistant `error`, idle `outcome`, session `outcome`); step 3 plans one `PATCH` per automation (full `action`, `to.session` and prompt ids replaced) and reads each back, keeping earlier results across retries; step 4 (two clicks) sets `metadata["opencode.session-handoff"].rotatedTo` on the old session, then calls RPC `rotate` with `confirm: true` (the gate runs again there and the server appends the successor line to the handoff).
- Stale answers are discarded by an attempt counter and a poll token; an RPC body always carries an `input` object (the server rejects one without it). No step runs without its button and the archive is refused until the replacement answered and every automation step 3 found was repointed and read back (`failedRepoints` is empty).

