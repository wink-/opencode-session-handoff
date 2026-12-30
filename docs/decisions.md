---
type: Decision
title: "Heuristic context sentinel and explicit handoff-gated rotation"
description: "Why the plugin estimates context from hooks, injects instructions instead of prompts, redacts in a local handoff, and gates archive on confirmation."
tags: [decision, handoff, opencode]
status: draft
---

# Decision: heuristic sentinel + confirmed handoff-gated rotation

## Context

Sessions grow until context compaction or manual rotation; workers and automation sessions need a durable handoff before rotation. OpenCode 2.6.7 exposes a `context` hook with system/messages/tools, a model catalog with context limits, `instructions.entry` for non-waking context blocks, and `session.update({archived:true})`; its plugin automation API lacks update. 2.7.0 also exposes `command.transform` and `session.prompt` to plugins and emits `session.compaction.ended` when a compaction finishes.

## Decision

- Estimate context from the outgoing request, scaled by a calibration learned from the provider's prompt counts and floored at the provider's last count; warn via a session instruction entry rather than sending a synthetic prompt or auto-compacting.
- Keep hysteresis (`warnAt - 0.05`) and model-change resets to avoid notification flapping. Drop the provider's last count on `session.compaction.ended`, on a payload below 60% of the previous request, and on a model change: a compacted session must not stay at its old level, and another tokenizer's counts say nothing about the new model.
- Treat a step without cache counts as a prompt size (`input` alone); only a step without `input` is ignored.
- Require a redacted local Markdown handoff before rotation; redact secrets at write time and report counts only.
- Gate `session_rotate` on `confirm:true` plus a handoff inside `outDir` that exists, holds text, names this session and is no older than `maxHandoffAgeMs`; report an already archived session without changes; verify archive by re-reading the session; never retarget automations automatically.
- Find a session's handoff on disk after a restart by file-name alias plus the session named in the header, rather than persisting plugin state: the file is the record.
- Ship `/rotate [target model]` as a command that only sends the rotation policy as a prompt. The server calls a command's `execute` with `{ sessionID, prompt: { text }, delivery }`; the command replaces the text and keeps the rest. Nothing rotates by itself: the archive stays behind `session_rotate`'s `confirm:true` plus handoff gate, and retargeting stays manual so the agent verifies the replacement first. The instruction names every kind of reference to the old session (automation targets, session ids quoted inside automation prompts, worker report targets, the session map), because a rotation that only repointed automation targets left a report target stale.
- Subscribe only to event names the current server emits. The server ignores an unknown name with a single `ignoring unknown event types` log line, so `session.compacted` (never emitted by 2.7.0) had disabled the compaction reset without any error; the isolated-load check now fails on that line.

## Consequences

- Warnings are non-disruptive and one per threshold; until the provider reports a first step the estimate is the uncalibrated payload estimate, and a calibration learned on one kind of content can lag when the content changes (it is smoothed and clamped).
- Handoff content is operator-visible local data; redaction is a safety net, not a guarantee.
- Users still retarget automations manually after rotation until OpenCode offers an automation update API.
- `/rotate` costs a model turn in the session it is run in and depends on the agent following the instruction; the durable safety lies in the gated tool, not the command.
