---
type: Project
title: "opencode-session-handoff"
description: "OpenCode V2 context-limit sentinel and structured local session handoff plugin with explicit confirmed rotation"
tags: [project, opencode, plugin, context, handoff]
x-lab-owner: "Oracle"
x-lab-stage: evaluated
x-lab-target: "opencode-plugin"
x-lab-victory: "An OpenCode V2 plugin that estimates context fill, injects one-time threshold warnings, writes a redacted structured handoff, and archives a session only on explicit confirmation with a handoff on record, verified by unit/wiring tests and isolated-server load"
x-lab-created: "2026-12-26T14:53:56Z"
x-lab-updated: "2026-12-30T05:05:00Z"
---

# opencode-session-handoff

Context-limit sentinel, redacted handoff writer and explicit rotation helper for OpenCode sessions.

## Purpose

Make long-running session rotation safe and repeatable: warn before the context window fills, capture goal/state/decisions/evidence/open questions/next steps in a durable local Markdown handoff, and archive only with confirmation. Complements the separate session-export helper rather than duplicating it.

## Scope

- Context estimate + model limit cache, warn/critical instruction injection with hysteresis, exempt agents.
- `session_handoff_write`, `session_handoff_status`, `session_rotate` tools with strict field validation and secret redaction.
- Explicit confirmed archive via `session.update`; list matching automations for manual retargeting.
- Tests and docs; no prompts, credentials, network calls or automatic automation edits.

## Victory criteria

- `bun test` (43 tests) and `eval/evaluate.sh` pass; plugin loads in OpenCode 2.6.7 isolated server and registers hooks/tools.
- Threshold warnings fire once per level, clear correctly (including after compaction and model change), and never fire for exempt agents; the estimate is calibrated by provider prompt counts and status explains its source; handoffs validate/redact/render/write and are read back; rotation refuses without confirmation, or with a missing, empty, stale or foreign handoff, is idempotent, and verifies archive.
- Limitations documented: heuristic estimate, redaction best-effort, automation retargeting manual on 2.6.7.

## Non-goals

- Exact tokenization, automatic prompt/summary generation, automatic automation retargeting, or deleting sessions.

## Evaluation plan

- Objective: `bash scripts/test.sh` (`bun test`, 43 tests), `bash eval/evaluate.sh` (tests + OKF validation when lab CLI present), isolated OpenCode 2.6.7 server load.
- Judgment: `eval/criteria.md`.
- Promotion target: `opencode-plugin`; manual install on a host's OpenCode config, requires approval.

## Stage history

- 2026-12-26: Chartered and built with context sentinel, handoff writer, rotation tool, tests and docs; stage `lab`.
- 2026-12-26: Independent review hardening, isolated 2.6.7 load evidence, and `lab eval` pass; stage `evaluated`.
- 2026-12-30: Long-session hardening: estimate calibration and compaction handling, handoff read-back/staleness gating/restart discovery, idempotent redaction, rotation idempotency; 43 tests.
