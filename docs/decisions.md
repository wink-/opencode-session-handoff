---
type: Decision
title: "Heuristic context sentinel and explicit handoff-gated rotation"
description: "Why the plugin estimates context from hooks, injects instructions instead of prompts, redacts in a local handoff, and gates archive on confirmation."
tags: [decision, handoff, opencode]
status: draft
---

# Decision: heuristic sentinel + confirmed handoff-gated rotation

## Context

Sessions grow until context compaction or manual rotation; workers and automation sessions need a durable handoff before rotation. OpenCode 2.6.7 exposes a `context` hook with system/messages/tools, a model catalog with context limits, `instructions.entry` for non-waking context blocks, and `session.update({archived:true})`; its plugin automation API lacks update.

## Decision

- Estimate context from the outgoing request plus provider-reported prompt tokens; warn via a session instruction entry rather than sending a synthetic prompt or auto-compacting.
- Keep hysteresis (`warnAt - 0.05`) and model-change resets to avoid notification flapping.
- Require a redacted local Markdown handoff before rotation; redact secrets at write time and report counts only.
- Gate `session_rotate` on `confirm:true` plus an existing handoff inside `outDir`; verify archive by re-reading the session; never retarget automations automatically.

## Consequences

- Warnings are non-disruptive and one per threshold; estimates can be off from exact tokenizers by a margin.
- Handoff content is operator-visible local data; redaction is a safety net, not a guarantee.
- Users still retarget automations manually after rotation until OpenCode offers an automation update API.
