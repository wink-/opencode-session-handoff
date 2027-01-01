---
type: Project
title: "opencode-session-handoff"
description: "OpenCode V2 context-limit sentinel and structured local session handoff plugin with explicit confirmed rotation and a Desktop /rotate wizard"
tags: [project, opencode, plugin, context, handoff]
x-lab-owner: "Oracle"
x-lab-stage: evaluated
x-lab-target: "opencode-plugin"
x-lab-victory: "An OpenCode V2 plugin that estimates context fill, injects one-time threshold warnings, writes a redacted structured handoff, archives a session only on explicit confirmation with a handoff on record, and offers a Desktop /rotate wizard that performs the rotation steps deterministically (handoff, replacement, repoint, archive) over server RPC, verified by unit/wiring tests, strict mock-host GUI tests, a declarations type-check and isolated-server load"
x-lab-created: "2026-12-26T14:53:56Z"
x-lab-updated: "2027-01-01T00:06:28Z"
---

# opencode-session-handoff

Context-limit sentinel, redacted handoff writer and explicit rotation helper for OpenCode sessions.

## Purpose

Make long-running session rotation safe and repeatable: warn before the context window fills, capture goal/state/decisions/evidence/open questions/next steps in a durable local Markdown handoff, and archive only with confirmation. Complements the separate session-export helper rather than duplicating it.

## Scope

- Context estimate + model limit cache, warn/critical instruction injection with hysteresis, exempt agents.
- `session_handoff_write`, `session_handoff_status`, `session_rotate` tools with strict field validation and secret redaction.
- Explicit confirmed archive via `session.update`; list matching automations for manual retargeting.
- Wizard RPC (`status`, `policy`, `rotate`) sharing the `session_rotate` gate; prompt texts in `src/policy.ts`.
- Desktop `/rotate [target model]` wizard (`gui/`): modal dialog, four button-gated steps, session-scoped progress, server-write (prompts, session, metadata, automation PATCH) and server-rpc.
- Tests and docs; no prompts other than the two rotation prompts the user triggers, no credentials, no network calls outside the OpenCode server.

## Victory criteria

- `bun test` (49 tests), `npm run test:gui` (manifest + strict mock-host GUI tests), the declarations type-check and `eval/evaluate.sh` pass; plugin loads in an isolated OpenCode server (2.6.7 at first evaluation, 2.7.0 re-verified 2026-12-30) and registers hooks, tools and the wizard RPC, with no server `rotate` command.
- Threshold warnings fire once per level, clear correctly (including after compaction and model change), and never fire for exempt agents; the estimate is calibrated by provider prompt counts and status explains its source; handoffs validate/redact/render/write and are read back; rotation refuses without confirmation, or with a missing, empty, stale or foreign handoff, is idempotent, and verifies archive.
- The wizard refuses without a routed session, an offline server, an unavailable RPC (no archive), an unknown target model, a stale handoff, and before the replacement answered; per-automation PATCH failures are reported per item.
- Limitations documented: heuristic estimate, redaction best-effort, session ids inside documents/notes/other sessions' instructions are not repointed automatically.

## Non-goals

- Exact tokenization, automatic prompt/summary generation, editing documents or other sessions' instructions, or deleting sessions.

## Evaluation plan

- Objective: `bash scripts/test.sh` (`bun test`, 49 tests), `bash eval/evaluate.sh` (tests + OKF validation when a validator is installed), isolated OpenCode server load (active, `/rotate` listed, no ignored event subscriptions).
- Judgment: `eval/criteria.md`.
- Promotion target: `opencode-plugin`; manual install on a host's OpenCode config, requires approval.

## Stage history

- 2026-12-26: Chartered and built with context sentinel, handoff writer, rotation tool, tests and docs; stage `lab`.
- 2026-12-26: Independent review hardening, isolated 2.6.7 load evidence, and `lab eval` pass; stage `evaluated`.
- 2026-12-30: Long-session hardening: estimate calibration and compaction handling, handoff read-back/staleness gating/restart discovery, idempotent redaction, rotation idempotency; 43 tests.
- 2026-12-30: Added the `/rotate` command, corrected the compaction event name for 2.7.0 and hardened the isolated-load check; 44 tests; verified on an isolated 2.7.0 server.
- 2026-12-31: Live-run fixes (0.3.0 → 0.3.1): the status model and the wizard's target picker keep the model variant; the successor's default title is `<old title> — rotated YYYY-MM-DD`; the rotation appends a successor footer to the handoff after the archive (the replacement prompt no longer asks the agent to edit the handoff); 49 tests.
