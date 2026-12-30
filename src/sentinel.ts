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
  /** The payload estimate of the last request, before calibration. */
  estimate: number | null
  /** Provider prompt tokens divided by the payload estimate of the same request, smoothed: how far the
   * character estimate runs below the provider's count. Null until the first step has been reported. */
  calibration: number | null
  /** Steps the provider has reported for the session, and model requests since the last handoff was written. */
  steps: number
  stepsSinceHandoff: number | null
  lastHandoffPath: string | null
  handoffWrittenAt: number | null
  lastNotifiedAt: number | null
  lastSeenAt: number | null
}

export type Action =
  | { type: "notify"; level: "warn" | "critical"; ratio: number; text: string }
  | { type: "clear"; reason: "below-threshold" | "model-changed" | "limit-unknown" | "context-shrank" }

export interface Observation {
  state: SessionState | null
  /** The ratio the warning levels are decided on; null when the model's limit is unknown. */
  ratio: number | null
  actions: Action[]
}

export type Recommendation = "rotate-now" | "handoff-now" | "none" | "unknown-limit" | "exempt"

/** What the reported token count rests on: the payload estimate alone, the estimate scaled by the provider's
 * counts so far, or the provider's last prompt size because that is larger than the estimate. */
export type EstimateSource = "none" | "payload" | "calibrated" | "provider"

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
  estimate: number | null
  calibration: number | null
  source: EstimateSource
  steps: number
  stepsSinceHandoff: number | null
  lastHandoffPath: string | null
  handoffWrittenAt: number | null
  lastSeenAt: number | null
  model: string | null
  recommendation: Recommendation
}

/** How far below `warnAt` the ratio must fall before a warning is cleared, so a ratio hovering at the threshold
 * does not inject and remove the warning on alternating requests. */
export const RESET_MARGIN = 0.05

export const INSTRUCTION_KEY = "session-handoff.sentinel"

/** A payload smaller than this share of the previous request means the context was compacted or cut: the
 * provider's last prompt size then describes a context that no longer exists. */
export const SHRINK_RATIO = 0.6
/** The calibration stays within these multiples of the payload estimate, so one odd step cannot swing it. */
export const CALIBRATION_RANGE: readonly [number, number] = [0.5, 5]

export const freshState = (): SessionState => ({
  level: "ok",
  model: null,
  tokens: null,
  limit: null,
  ratio: null,
  observedInput: null,
  estimate: null,
  calibration: null,
  steps: 0,
  stepsSinceHandoff: null,
  lastHandoffPath: null,
  handoffWrittenAt: null,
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

/** The prompt size the provider reported for a step, when it reported one: input plus cache reads and writes.
 * A provider that reports no cache counts is still heard; one that reports no input is not. */
export function observedPromptTokens(tokens: SessionTokens | undefined): number | null {
  if (!tokens || typeof tokens !== "object" || !Number.isFinite(tokens.input)) return null
  const parts = [tokens.input, tokens.cache?.read ?? 0, tokens.cache?.write ?? 0]
  if (!parts.every((part) => typeof part === "number" && Number.isFinite(part) && part >= 0)) return null
  return parts.reduce((sum, part) => sum + part, 0)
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

  /** Called with each model request. Decides the level from the larger of the calibrated estimate and the last
   * reported prompt size, and returns the instruction to inject or remove, at most one per level change. */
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
    const changed = state.model !== null && state.model !== key
    if (changed) {
      // A new model means a new limit and a new tokenizer: warn again on its terms, and drop the old model's
      // warning, prompt size and calibration first.
      if (state.level !== "ok") actions.push({ type: "clear", reason: "model-changed" })
      state.level = "ok"
      state.observedInput = null
      state.calibration = null
    }
    const shrank = state.estimate !== null && input.tokens < state.estimate * SHRINK_RATIO
    if (shrank) state.observedInput = null
    const calibrated = input.tokens * (state.calibration ?? 1)
    const observed = state.observedInput
    const effective = Math.max(calibrated, observed ?? 0)
    const source: EstimateSource = observed !== null && observed >= calibrated ? "provider" : state.calibration !== null ? "calibrated" : "payload"
    const ratio = limit ? effective / limit : null
    state.model = key
    state.estimate = input.tokens
    state.tokens = effective
    state.limit = limit
    state.ratio = ratio
    state.lastSeenAt = input.now
    if (state.stepsSinceHandoff !== null) state.stepsSinceHandoff += 1
    const level: Level = ratio === null ? "ok" : ratio >= this.options.criticalAt ? "critical" : ratio >= this.options.warnAt ? "warn" : "ok"
    if (state.level !== "ok" && level === "ok" && (ratio === null || ratio <= this.options.warnAt - RESET_MARGIN)) {
      actions.push({ type: "clear", reason: ratio === null ? "limit-unknown" : shrank ? "context-shrank" : "below-threshold" })
      state.level = "ok"
    } else if (level !== "ok" && level !== state.level) {
      actions.push({ type: "notify", level, ratio: ratio as number, text: warningText(level, effective, limit, ratio as number) })
      state.level = level
      state.lastNotifiedAt = input.now
    }
    return { state, ratio, actions }
  }

  /** The provider's token count for the session's last step. The prompt it describes is the one the last
   * estimate measured, so the two set the calibration; the count also floors the next estimate. */
  noteStep(sessionID: string, tokens: SessionTokens | undefined): void {
    const state = this.states.get(sessionID)
    if (!state) return
    const observed = observedPromptTokens(tokens)
    if (observed === null) return
    if (state.estimate !== null && state.estimate > 0) {
      const factor = Math.min(CALIBRATION_RANGE[1], Math.max(CALIBRATION_RANGE[0], observed / state.estimate))
      state.calibration = state.calibration === null ? factor : (state.calibration + factor) / 2
    }
    state.observedInput = observed
    state.steps += 1
  }

  /** The session was compacted: the provider's last prompt size no longer describes the context. */
  noteCompacted(sessionID: string): void {
    const state = this.states.get(sessionID)
    if (!state) return
    state.observedInput = null
  }

  recordHandoff(sessionID: string, path: string, now: number): void {
    const state = this.states.get(sessionID) ?? freshState()
    state.lastHandoffPath = path
    state.handoffWrittenAt = now
    state.stepsSinceHandoff = 0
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
      estimate: state.estimate,
      calibration: state.calibration,
      source: state.estimate === null ? "none" : state.observedInput !== null && state.observedInput >= state.estimate * (state.calibration ?? 1) ? "provider" : state.calibration !== null ? "calibrated" : "payload",
      steps: state.steps,
      stepsSinceHandoff: state.stepsSinceHandoff,
      lastHandoffPath: state.lastHandoffPath,
      handoffWrittenAt: state.handoffWrittenAt,
      lastSeenAt: state.lastSeenAt,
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
