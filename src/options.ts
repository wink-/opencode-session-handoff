// Options: validated strictly. Anything unknown or malformed throws, so the plugin fails to load rather
// than run with a guessed setting.
import type { PluginLogger } from "./types.ts"

export interface Options {
  /** The ratio of the context limit at which the first warning is injected once. */
  warnAt: number
  /** The ratio at which the critical warning replaces the first one. */
  criticalAt: number
  /** Characters per token for the estimate. */
  charsPerToken: number
  /** Absolute directory the handoffs are written to. */
  outDir: string
  /** Inject the warnings as session instructions. */
  notify: boolean
  /** Agents whose sessions are never measured or warned. */
  exemptAgents: string[]
  /** Longest accepted length of one handoff field or list item, in characters. */
  maxFieldChars: number
  /** Most items accepted in one handoff list. */
  maxItems: number
  /** How long a model's context limit is reused before the model list is read again, in milliseconds. */
  limitCacheMs: number
  /** How old a handoff may be when a rotation relies on it, in milliseconds; 0 turns the age check off. */
  maxHandoffAgeMs: number
  /** Where the plugin logs. */
  log: PluginLogger
}

export class OptionError extends Error {
  constructor(message: string) {
    super(`session-handoff options: ${message}`)
    this.name = "OptionError"
  }
}

export const DEFAULT_OUT_DIR = "~/.local/state/opencode/handoffs"

export const DEFAULTS: Readonly<Omit<Options, "log" | "outDir">> = {
  warnAt: 0.75,
  criticalAt: 0.9,
  charsPerToken: 4,
  notify: true,
  exemptAgents: [],
  maxFieldChars: 4000,
  maxItems: 50,
  limitCacheMs: 300_000,
  maxHandoffAgeMs: 86_400_000,
}

export const OPTION_KEYS = [
  "warnAt",
  "criticalAt",
  "charsPerToken",
  "outDir",
  "notify",
  "exemptAgents",
  "maxFieldChars",
  "maxItems",
  "limitCacheMs",
  "maxHandoffAgeMs",
  "log",
] as const

export const DEFAULT_LOGGER: PluginLogger = (message, fields) => {
  const rest = Object.entries(fields ?? {})
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" ")
  console.error(`[session-handoff] ${message}${rest ? " " + rest : ""}`)
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

function ratio(value: unknown, name: string): number {
  if (!finite(value) || value <= 0 || value > 1) throw new OptionError(`${name} must be a number above 0 and at most 1`)
  return value
}

function positiveInteger(value: unknown, name: string): number {
  if (!finite(value) || !Number.isInteger(value) || value <= 0) throw new OptionError(`${name} must be a positive whole number`)
  return value
}

/** Expands a leading `~` and requires an absolute path: a relative one would depend on the server's cwd. */
export function normalizeOutDir(value: unknown, path: { resolve(path: string): string }, home: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new OptionError("outDir must be a non-empty string")
  let candidate = value.trim()
  if (candidate === "~" || candidate.startsWith("~/")) candidate = home + candidate.slice(1)
  if (!candidate.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(candidate)) {
    throw new OptionError("outDir must be absolute (a leading ~ is allowed)")
  }
  return path.resolve(candidate)
}

export function validateOptions(
  raw: unknown,
  deps: { path: { resolve(path: string): string }; home: string; log?: PluginLogger } = { path: { resolve: (p) => p }, home: "" },
): Options {
  if (raw === undefined) raw = {}
  if (!isPlainObject(raw)) throw new OptionError("must be an object")
  for (const key of Object.keys(raw)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) throw new OptionError(`unknown option "${key}"`)
  }
  const options: Options = {
    ...DEFAULTS,
    outDir: normalizeOutDir(raw.outDir ?? DEFAULT_OUT_DIR, deps.path, deps.home),
    log: deps.log ?? DEFAULT_LOGGER,
  }
  if (raw.warnAt !== undefined) options.warnAt = ratio(raw.warnAt, "warnAt")
  if (raw.criticalAt !== undefined) options.criticalAt = ratio(raw.criticalAt, "criticalAt")
  if (!(options.warnAt < options.criticalAt)) throw new OptionError("warnAt must be below criticalAt")
  if (raw.charsPerToken !== undefined) {
    if (!finite(raw.charsPerToken) || raw.charsPerToken <= 0) throw new OptionError("charsPerToken must be a number above 0")
    options.charsPerToken = raw.charsPerToken
  }
  if (raw.notify !== undefined) {
    if (typeof raw.notify !== "boolean") throw new OptionError("notify must be true or false")
    options.notify = raw.notify
  }
  if (raw.exemptAgents !== undefined) {
    const agents = raw.exemptAgents
    if (!Array.isArray(agents) || !agents.every((agent) => typeof agent === "string" && agent.trim() !== "")) {
      throw new OptionError("exemptAgents must be an array of agent names")
    }
    options.exemptAgents = [...new Set(agents as string[])]
  }
  if (raw.maxFieldChars !== undefined) options.maxFieldChars = positiveInteger(raw.maxFieldChars, "maxFieldChars")
  if (raw.maxItems !== undefined) options.maxItems = positiveInteger(raw.maxItems, "maxItems")
  if (raw.limitCacheMs !== undefined) options.limitCacheMs = positiveInteger(raw.limitCacheMs, "limitCacheMs")
  if (raw.maxHandoffAgeMs !== undefined) {
    const value = raw.maxHandoffAgeMs
    if (!finite(value) || !Number.isInteger(value) || value < 0) throw new OptionError("maxHandoffAgeMs must be a whole number of milliseconds, 0 or more")
    options.maxHandoffAgeMs = value
  }
  if (raw.log !== undefined) {
    if (typeof raw.log !== "function") throw new OptionError("log must be a function (injectable in tests; not a JSON setting)")
    options.log = raw.log as PluginLogger
  }
  return options
}
