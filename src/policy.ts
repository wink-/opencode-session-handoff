// The instruction texts of a rotation, in one place. The Desktop wizard fetches them over RPC (`policy`) and
// never keeps a copy: a change here reaches every client without a GUI release.
//
// Three prompts, each sent with `delivery: "queue"` so it never interrupts a running turn:
// - `handoffPrompt`: asks the old session's agent to write the handoff and reply with its path only;
// - `replacementPrompt`: the first prompt of the new session, a function of the handoff path and the old
//   session's alias;
// - the `REPLY_PREFIX` the new session answers with first, so the wizard can recognise a ready replacement.

import { sessionAlias } from "./sentinel.ts"

export const HANDOFF_PROMPT = [
  "The user is rotating this session to a fresh one because its context is filling up. Write the handoff now, without any other work:",
  "1. Call session_handoff_status to see the context estimate and whether a handoff is already on record.",
  "2. Call session_handoff_write with goal, state, decisions, evidence, open_questions and next_steps. Include: the current model and the target model, every automation id and session reference that points at this session, open tasks and pull requests, evidence paths (files, logs, branches) and the exact next steps. Never include secrets, tokens or passwords.",
  "3. Reply with the handoff file path only, on a single line. Do not create sessions, change automations or archive anything: the rotation wizard does each of those steps itself after checking the handoff.",
].join("\n")

/** What a handoff prompt adds when the user chose a target model. */
export function handoffPrompt(target?: string | null): string {
  const wanted = typeof target === "string" && target.trim() ? target.trim() : ""
  if (!wanted) return HANDOFF_PROMPT
  return HANDOFF_PROMPT.replace("the current model and the target model", `the current model and the target model (${wanted})`)
}

/** The named placeholders of `REPLACEMENT_TEMPLATE`. */
export const REPLACEMENT_PLACEHOLDERS = ["handoffPath", "oldAlias", "target"] as const

export const REPLACEMENT_TEMPLATE = [
  "You are the replacement for session {{oldAlias}}, which was rotated because its context was filling up.",
  "1. Read the handoff at {{handoffPath}} first, in full.",
  "2. Verify the repository and operations state it describes before trusting it (git status, open PRs, running jobs).",
  "3. Continue its next_steps. Record the new session id in the daybook and session map, if the handoff names them. Do not edit the handoff file: the server appends the successor line to it when the old session is archived.",
  "Reply first with one line only: `Ready: {{handoffPath}}`",
].join("\n")

export const REPLY_PREFIX = "Ready: "

/** Fills `{{name}}` placeholders; an unknown placeholder stays visible rather than silently empty. */
export function fillTemplate(template: string, values: Record<string, string | null | undefined>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
    const value = values[name]
    return typeof value === "string" ? value : whole
  })
}

/** The first prompt of the replacement session for `oldSessionID`'s handoff. */
export function replacementPrompt(input: { handoffPath: string; oldSessionID: string; target?: string | null }): string {
  return fillTemplate(REPLACEMENT_TEMPLATE, {
    handoffPath: input.handoffPath,
    oldAlias: sessionAlias(input.oldSessionID),
    target: input.target ?? "",
  })
}

export interface Policy {
  handoffPrompt: string
  /** Filled when `handoffPath` and `sessionID` are given; otherwise the template and its placeholders. */
  replacementPrompt: string
  replacementTemplate: string
  /** The line prefix the replacement session answers with first. */
  replyPrefix: string
  /**
   * The server's clock (`Date.now()`, milliseconds) when the policy was served. The wizard compares the
   * handoff file's `modifiedAt` (the server's file system) against it, so a Desktop clock that drifts from
   * the server's cannot make a fresh handoff look too old.
   */
  now: number
}

/** What the wizard needs: both prompts for one rotation. */
export function policy(input: { target?: unknown; handoffPath?: unknown; sessionID?: unknown } = {}, now: number = Date.now()): Policy {
  const target = typeof input.target === "string" && input.target.trim() ? input.target.trim() : null
  const handoffPath = typeof input.handoffPath === "string" && input.handoffPath.trim() ? input.handoffPath.trim() : ""
  const sessionID = typeof input.sessionID === "string" && input.sessionID.trim() ? input.sessionID.trim() : ""
  const filled = handoffPath && sessionID ? replacementPrompt({ handoffPath, oldSessionID: sessionID, target }) : REPLACEMENT_TEMPLATE
  return { handoffPrompt: handoffPrompt(target), replacementPrompt: filled, replacementTemplate: REPLACEMENT_TEMPLATE, replyPrefix: REPLY_PREFIX, now }
}
