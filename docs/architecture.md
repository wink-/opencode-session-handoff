---
type: System
title: "opencode-session-handoff architecture"
description: "Components, context-estimate flow, handoff redaction/writing, rotation guards and boundaries."
tags: [architecture, opencode, plugin, handoff]
status: draft
---

# Overview

`opencode-session-handoff` is an OpenCode V2 server plugin (`Plugin.define({ id: "opencode.session-handoff" })`). It registers a `context` session hook, an event subscriber, and three tools (`session_handoff_write`, `session_handoff_status`, `session_rotate`).

## Components

| Component | Responsibility | Location |
| --- | --- | --- |
| Entry | Validates options, wires context hook/events/tools, logs active/cleaned state | `index.ts` |
| Options | Strict validation (thresholds, charsPerToken, outDir, notify, exempt agents, caps) | `src/options.ts` |
| Estimate | JSON char count of system/messages/tools; model-limit cache with TTL and failure retention | `src/estimate.ts` |
| Redaction | Pattern redaction for keys/tokens/passwords/URLs/private keys; counts only in summaries | `src/redact.ts` |
| Sentinel | Per-session level state, warn/critical transitions, hysteresis reset, observed prompt tokens, recommendations | `src/sentinel.ts` |
| Handoff | Field validation, redaction, Markdown rendering, date/alias filename, atomic-ish write into outDir | `src/handoff.ts` |
| Tools | Write/status/rotate handlers; rotate requires confirm + handoff inside outDir; verifies archive; lists matching automations | `index.ts` |

## Flow

1. On each agent-loop request, `context` estimates tokens from `system`, `messages`, `tools` and the larger of that estimate or the last provider-reported prompt size (`session.step.ended` tokens via event stream).
2. `Sentinel.observe` compares against the model context limit; emits at most one `notify` per level transition or a `clear` (below-threshold/model-changed/limit-unknown). The plugin injects/removes a session instruction (`session-handoff.sentinel`) when `notify` is true.
3. `session_handoff_write` validates required fields, caps, redacts secrets, writes Markdown to `<outDir>/<UTC-date>-<session-alias>-handoff.md`, records `lastHandoffPath`, and returns path plus redaction summary.
4. `session_rotate` requires `confirm:true`, a recorded or supplied handoff inside `outDir`, and an existing file. `archive:false` returns a plan only; otherwise it calls `session.update({archived:true})`, re-reads `time.archived`, forgets state, and lists automation IDs for manual retargeting.

## Boundaries

- Context size is heuristic (JSON chars / `charsPerToken`, combined with provider prompt tokens when available); no tokenizer or model call.
- Redaction is pattern-based best-effort; handoff files are local notes and may include session id/directory.
- Automation retargeting is not automated (2.6.7 exposes only create/list/delete).
- No prompts, network calls, credentials or session deletion.
