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
- The agent-written handoff costs one model turn; the mechanical steps no longer depend on the agent following an instruction (see the wizard decision below).


---

# Decision: a deterministic Desktop wizard instead of an agent-driven `/rotate`

## Context

The first `/rotate` under the agent-driven policy (a server command that sent the whole rotation policy as a prompt) left two stale automation references behind and archived the old session before the replacement had answered. Every mechanical step depended on the agent reading and executing a long instruction.

## Decision

- The Desktop GUI plugin owns `/rotate`: a modal dialog performs the steps itself in a fixed order (handoff, replacement, repoint, archive), each behind its own button enabled when the previous step succeeded. The agent writes only the handoff text (`session_handoff_write`), asked by a prompt the server provides over RPC.
- **The server `rotate` command was removed.** In the composer a *server* command with the same name wins over a Desktop plugin's local slash command: `run_slash` returns early when `GET /api/command` lists the typed name (OpenCode v2.6.7 `packages/desktop/features/composer-input/src/slash.rs`, unchanged on the `dev` branch at 2026-12-30; `anomalyco/opencode` has no `main` branch). Keeping both would keep the server command winning.
- `server-write` permits every non-GET/HEAD `Server.RequestAsync` (no path exclusions in the 2.6.7 host or declarations), so the wizard patches automations and session metadata directly; `server-rpc` (implied by `server-write`) reaches the server plugin's RPC.
- Prompt texts live in `src/policy.ts` and are fetched over RPC (`policy`), so the GUI never duplicates them. The archive goes through RPC `rotate`, which shares `rotateSession` with the `session_rotate` tool: one gate (confirm, handoff inside `outDir`, present, holding text, naming the session, not stale), one archive, one verification.
- The wizard keeps what the session itself chose: the status names the model with its variant (`provider/id#variant`) and that key is the default target — valid whenever its base model is in the directory's list — and step 2 creates the replacement with the same variant, so a rotation never silently downgrades the model. The successor's default title is `<old title> — rotated YYYY-MM-DD` (local date, an existing dated suffix replaced), so two rotations cannot both carry the original title. After the archive is confirmed, the shared rotation appends a `## Successor` line to the handoff from the old session's `rotatedTo` metadata; the replacement prompt tells the new session to record its id in the daybook and session map but not to edit the handoff file, because the server adds that line itself (and agents may be unable to write to the handoffs directory).

## Consequences

- Stale references and premature archives are prevented structurally: step 4 is disabled until the replacement answered and every automation step 3 found was repointed and read back; a failed PATCH blocks the archive, is named in the dialog and offers Retry for step 3 (a retry plans only what still points at the old session and keeps the earlier results).
- "Written after the click" is judged on the server's clock (`now` from the policy RPC) because Desktop and server can be different machines; the idle rule reads 2.7.0's `time.idle` against `time.busy`, which stays after a run.
- Without the server plugin's RPC (older server, plugin not loaded) the dialog still shows the overview from HTTP but offers no archive and says so; it never archives through a bare `PATCH`.
- Session ids inside documents, notes and other sessions' instructions cannot be found or edited by the wizard; the dialog lists them as a reminder after step 3.
- The dialog's look and the slash/palette registration can only be confirmed in a real Desktop; the tests run the real `gui/*.js` against a strict mock host built from the release's declarations and type-check them against the declarations themselves.

