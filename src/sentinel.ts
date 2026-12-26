// The sentinel: one state per session, moved by the estimate of each model request.
import { modelKey } from "./estimate.ts"
import type { Options } from "./options.ts"
import type { SessionTokens } from "./types.ts"

export type Level = "ok" | "warn" | "critical"

export interface SessionState {
  level: Level
  model: string | null
  tokens: number | null
  limit: number | null
  ratio: number | null
  /** Prompt tokens the provider reported for the session's last step: input plus cache reads and writes. */
  observedInput: number | null
  lastHandoffPath: string | null
  lastNotifiedAt: number | null
  lastSeenAt: number | null
}

export type Action =
  | { type: "notify"; level: "warn" | "critical"; ratio: number; text: string }
  | { type: "clear"; reason: "below-threshold" | "model-changed" | "limit-unknown" }

export interface Observation {
  state: SessionState | null
  /** The ratio the warning levels are decided on; null when the model's limit is unknown. */
  ratio: number | null
  actions: Action[]
}

export type Recommendation = "rotate-now" | "handoff-now" | "none" | "unknown-limit" | "exempt"

export interface Status {
  level: Level
  tokens: number | null
  limit: number | null
  ratio: number | null
  warnAt: number
  criticalAt: number
  notify: boolean
  notified: boolean
  observedInput: number | null
  lastHandoffPath: string | null
  model: string | null
  recommendation: Recommendation
}

/** How far below `warnAt` the ratio must fall before a warning is cleared, so a ratio hovering at the threshold
 * does not inject and remove the warning on alternating requests. */
export const RESET_MARGIN = 0.05

export const INSTRUCTION_KEY = "session-handoff.sentinel"

export const freshState = (): SessionState => ({
  level: "ok",
  model: null,
  tokens: null,
  limit: null,
  ratio: null,
  observedInput: null,
  lastHandoffPath: null,
  lastNotifiedAt: null,
  lastSeenAt: null,
})

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`
/** A token count rounded to the nearest hundred: a warning should not claim more precision than it has. */
const count = (tokens: number) => (Math.round(tokens / 100) * 100).toLocaleString("en-US")

export function warningText(level: "warn" | "critical", tokens: number, limit: number | null, ratio: number): string {
  const size = limit ? `about ${count(tokens)} of ${limit.toLocaleString("en-US")} tokens, ${percent(ratio)} of this model's context` : `about ${count(tokens)} tokens`
  if (level === "critical") {
    return (
      `[session-handoff] CRITICAL: the context is at ${size} (estimated). Do it now, before anything else: ` +
      "call session_handoff_write with the goal, the current state, the decisions, the evidence, the open questions and the next steps. " +
      "Then tell the user where the handoff is and stop starting new work. To rotate, session_rotate needs confirm:true and that handoff."
    )
  }
  return (
    `[session-handoff] The context is at ${size} (estimated). Before it fills: write a handoff with session_handoff_write ` +
    "(goal, state, decisions, evidence, open_questions, next_steps) and keep it current. Avoid large new tasks in this session."
  )
}

/** The prompt size the provider reported for a step, when it reported one. */
export function observedPromptTokens(tokens: SessionTokens | undefined): number | null {
  if (!tokens || typeof tokens !== "object") return null
  const parts = [tokens.input, tokens.cache?.read, tokens.cache?.write]
  if (!parts.every((part) => typeof part === "number" && Number.isFinite(part))) return null
  return (parts as number[]).reduce((sum, part) => sum + part, 0)
}

export class Sentinel {
  private readonly states = new Map<string, SessionState>()
  private readonly options: Options
  private readonly limits: (model: { providerID: string; id: string }) => Promise<number | null>

  constructor(options: Options, limits: (model: { providerID: string; id: string }) => Promise<number | null>) {
    this.options = options
    this.limits = limits
  }

  isExempt(agent: string): boolean {
    return this.options.exemptAgents.includes(agent)
  }

  /** Called with each model request. Decides the level from the larger of the estimate and the last reported
   * prompt size, and returns the instruction to inject or remove, at most one per level change. */
  async observe(input: {
    sessionID: string
    agent: string
    model: { providerID: string; id: string }
    tokens: number
    now: number
  }): Promise<Observation> {
    if (this.isExempt(input.agent)) return { state: null, ratio: null, actions: [] }
    const state = this.states.get(input.sessionID) ?? freshState()
    this.states.set(input.sessionID, state)
    const actions: Action[] = []
    const key = modelKey(input.model)
    const limit = await this.limits(input.model)
    const effective = Math.max(input.tokens, state.observedInput ?? 0)
    const ratio = limit ? effective / limit : null
    const changed = state.model !== null && state.model !== key
    state.model = key
    state.tokens = effective
    state.limit = limit
    state.ratio = ratio
    state.lastSeenAt = input.now
    if (changed) {
      // A new model means a new limit: warn again on its terms, and drop the old model's warning first.
      if (state.level !== "ok") actions.push({ type: "clear", reason: "model-changed" })
      state.level = "ok"
    }
    const level: Level = ratio === null ? "ok" : ratio >= this.options.criticalAt ? "critical" : ratio >= this.options.warnAt ? "warn" : "ok"
    if (state.level !== "ok" && level === "ok" && (ratio === null || ratio <= this.options.warnAt - RESET_MARGIN)) {
      actions.push({ type: "clear", reason: ratio === null ? "limit-unknown" : "below-threshold" })
      state.level = "ok"
    } else if (level !== "ok" && level !== state.level) {
      actions.push({ type: "notify", level, ratio: ratio as number, text: warningText(level, effective, limit, ratio as number) })
      state.level = level
      state.lastNotifiedAt = input.now
    }
    return { state, ratio, actions }
  }

  /** The provider's token count for the session's last step. */
  noteStep(sessionID: string, tokens: SessionTokens | undefined): void {
    const state = this.states.get(sessionID)
    if (!state) return
    const observed = observedPromptTokens(tokens)
    if (observed !== null) state.observedInput = observed
  }

  recordHandoff(sessionID: string, path: string, now: number): void {
    const state = this.states.get(sessionID) ?? freshState()
    state.lastHandoffPath = path
    state.lastSeenAt = now
    this.states.set(sessionID, state)
  }

  handoffPath(sessionID: string): string | null {
    return this.states.get(sessionID)?.lastHandoffPath ?? null
  }

  /** Drops everything known about a session; used after archiving. */
  forget(sessionID: string): boolean {
    return this.states.delete(sessionID)
  }

  status(sessionID: string, agentExempt = false): Status {
    const state = this.states.get(sessionID) ?? freshState()
    const ratio = state.ratio
    const recommendation: Recommendation = agentExempt
      ? "exempt"
      : ratio === null
        ? state.tokens === null
          ? "none"
          : "unknown-limit"
        : ratio >= this.options.criticalAt
          ? "rotate-now"
          : ratio >= this.options.warnAt
            ? "handoff-now"
            : "none"
    return {
      level: state.level,
      tokens: state.tokens,
      limit: state.limit,
      ratio,
      warnAt: this.options.warnAt,
      criticalAt: this.options.criticalAt,
      notify: this.options.notify,
      notified: state.level !== "ok",
      observedInput: state.observedInput,
      lastHandoffPath: state.lastHandoffPath,
      model: state.model,
      recommendation,
    }
  }
}

/** A short alias for a session in logs: six hex digits of a digest, never the id itself. */
export function sessionAlias(sessionID: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < sessionID.length; index += 1) {
    hash ^= sessionID.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `s-${hash.toString(16).padStart(8, "0").slice(0, 6)}`
}
