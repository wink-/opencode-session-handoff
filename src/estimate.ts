// The context estimate and the model's context limit.
import type { ModelInfoLike, ModelListResult } from "./types.ts"

export interface Estimate {
  chars: number
  systemChars: number
  messageChars: number
  toolChars: number
  tokens: number
}

/** The length of a value as the model would receive it, in characters. Unserializable values count as 0. */
export function jsonChars(value: unknown): number {
  if (value === undefined) return 0
  try {
    return JSON.stringify(value).length
  } catch {
    // One element that cannot be serialized (a cycle, a BigInt) must not blank a whole message list.
    return Array.isArray(value) ? value.reduce((sum, item) => sum + jsonChars(item), 0) : 0
  }
}

/** Tokens are estimated from the whole request: system instructions, messages and tool schemas. */
export function estimateContext(
  event: { system: unknown; messages: unknown; tools?: unknown },
  charsPerToken: number,
): Estimate {
  const systemChars = jsonChars(event.system)
  const messageChars = jsonChars(event.messages)
  const toolChars = event.tools === undefined ? 0 : jsonChars(event.tools)
  const chars = systemChars + messageChars + toolChars
  return { chars, systemChars, messageChars, toolChars, tokens: Math.ceil(chars / charsPerToken) }
}

/** A model is keyed by provider and id, the two fields the `context` hook carries. */
export function modelKey(model: { providerID: string; id: string }): string {
  return `${model.providerID}/${model.id}`
}

/** Reads a model list that is `{ location, data }` (2.6.7) or a plain array. */
export function parseModelList(result: ModelListResult): ModelInfoLike[] {
  if (Array.isArray(result)) return result as ModelInfoLike[]
  if (result && typeof result === "object" && Array.isArray((result as { data?: unknown }).data)) {
    return (result as { data: ModelInfoLike[] }).data
  }
  return []
}

/** The context limit of one model in the list, by provider and id; null when the list does not say. */
export function limitFor(list: ModelInfoLike[], model: { providerID: string; id: string }): number | null {
  const match = list.find((item) => item.providerID === model.providerID && (item.id === model.id || item.modelID === model.id))
  const limit = match?.limit?.context
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : null
}

/** Caches the model list for a while, so the hook does not read it before every model request. */
export class LimitCache {
  private list: ModelInfoLike[] | null = null
  private readAt: number | null = null
  private pending: Promise<void> | null = null
  private readonly load: () => Promise<ModelListResult>
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(load: () => Promise<ModelListResult>, ttlMs: number, now: () => number) {
    this.load = load
    this.ttlMs = ttlMs
    this.now = now
  }

  /** Age of the cached list in milliseconds, or null when nothing is cached. */
  age(): number | null {
    return this.readAt === null ? null : Math.max(0, this.now() - this.readAt)
  }

  async refresh(): Promise<void> {
    if (this.pending) return this.pending
    this.pending = (async () => {
      try {
        this.list = parseModelList(await this.load())
        this.readAt = this.now()
      } finally {
        this.pending = null
      }
    })()
    return this.pending
  }

  /** The limit for a model, reading the list again when it is stale; null when still unknown. */
  async get(model: { providerID: string; id: string }): Promise<number | null> {
    if (this.list === null || this.readAt === null || this.now() - this.readAt >= this.ttlMs) {
      try {
        await this.refresh()
      } catch {
        if (this.list === null) return null
      }
    }
    const list = this.list
    if (!list) return null
    return limitFor(list, model)
  }

  /** Why `get` would return null for a model, in a word: the list could not be read, or the model is not in it. */
  explain(model: { providerID: string; id: string }): "known" | "model-not-listed" | "list-unavailable" {
    const list = this.list
    if (!list) return "list-unavailable"
    return limitFor(list, model) === null ? "model-not-listed" : "known"
  }
}
