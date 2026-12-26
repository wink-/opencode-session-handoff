// Handoff validation, redaction, Markdown rendering and file writing.
import { redact, describeRedaction, type RedactionCounts } from "./redact.ts"
import { sessionAlias } from "./sentinel.ts"
import type { HandoffDeps } from "./types.ts"
import type { Options } from "./options.ts"

export const HANDOFF_FIELDS = ["goal", "state", "decisions", "evidence", "open_questions", "next_steps"] as const
export type HandoffFieldName = (typeof HANDOFF_FIELDS)[number]

export type HandoffInput = Partial<Record<HandoffFieldName, unknown>>

export interface NormalizedHandoff {
  goal: string[]
  state: string[]
  decisions: string[]
  evidence: string[]
  open_questions: string[]
  next_steps: string[]
}

export interface HandoffMeta {
  sessionID: string
  agent?: string
  model?: { providerID: string; id: string; variant?: string } | null
  directory?: string
  tokens?: number | null
  limit?: number | null
  ratio?: number | null
}

export interface HandoffResult {
  ok: true
  path: string
  fileName: string
  redaction: { total: number; counts: RedactionCounts; description: string }
  fields: NormalizedHandoff
}

export interface HandoffFailure {
  ok: false
  error: string
}

const REQUIRED: HandoffFieldName[] = ["goal", "state", "next_steps"]

function list(value: unknown, name: string, options: Options): string[] {
  const raw = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  if (raw.length > options.maxItems) throw new Error(`${name} has ${raw.length} items; the maximum is ${options.maxItems}`)
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") throw new Error(`${name} must be a string or an array of strings`)
    const text = item.trim()
    if (!text) continue
    if (text.length > options.maxFieldChars) throw new Error(`${name} item exceeds ${options.maxFieldChars} characters`)
    out.push(text)
  }
  return out
}

export function normalizeHandoff(raw: unknown, options: Options): { ok: true; fields: NormalizedHandoff; counts: RedactionCounts; total: number } | HandoffFailure {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "handoff must be an object" }
  const input = raw as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!(HANDOFF_FIELDS as readonly string[]).includes(key)) return { ok: false, error: `unknown field ${JSON.stringify(key)}` }
  }
  const fields = {} as NormalizedHandoff
  const totals: RedactionCounts = {}
  let total = 0
  for (const name of HANDOFF_FIELDS) {
    let items: string[]
    try {
      items = list(input[name], name, options)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "invalid field" }
    }
    if (REQUIRED.includes(name) && items.length === 0) return { ok: false, error: `${name} is required and cannot be empty` }
    const redacted: string[] = []
    for (const item of items) {
      const cleaned = redact(item)
      redacted.push(cleaned.text)
      total += cleaned.total
      for (const [kind, count] of Object.entries(cleaned.counts)) {
        totals[kind as keyof RedactionCounts] = (totals[kind as keyof RedactionCounts] ?? 0) + (count ?? 0)
      }
    }
    fields[name] = redacted
  }
  return { ok: true, fields, counts: totals, total }
}

const LABELS: Record<HandoffFieldName, string> = {
  goal: "Goal",
  state: "State",
  decisions: "Decisions",
  evidence: "Evidence",
  open_questions: "Open questions",
  next_steps: "Next steps",
}

const LIST_FIELDS: HandoffFieldName[] = ["decisions", "evidence", "open_questions", "next_steps"]

export function handoffFileName(date: Date, sessionID: string): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, "0")
  const d = String(date.getUTCDate()).padStart(2, "0")
  const hh = String(date.getUTCHours()).padStart(2, "0")
  const mm = String(date.getUTCMinutes()).padStart(2, "0")
  const ss = String(date.getUTCSeconds()).padStart(2, "0")
  const ms = String(date.getUTCMilliseconds()).padStart(3, "0")
  return `${y}-${m}-${d}-${hh}${mm}${ss}${ms}Z-${sessionAlias(sessionID)}-handoff.md`
}

export function renderHandoff(meta: HandoffMeta, fields: NormalizedHandoff, now: Date): string {
  const model = meta.model ? `${meta.model.providerID}/${meta.model.id}${meta.model.variant ? `#${meta.model.variant}` : ""}` : "unknown"
  const ratio = meta.ratio === null || meta.ratio === undefined ? "unknown" : `${Math.round(meta.ratio * 100)}%`
  const tokens = meta.tokens === null || meta.tokens === undefined ? "unknown" : String(meta.tokens)
  const limit = meta.limit === null || meta.limit === undefined ? "unknown" : String(meta.limit)
  const lines = [
    `# Session handoff — ${sessionAlias(meta.sessionID)}`,
    "",
    `- Session: ${meta.sessionID}`,
    `- Agent: ${meta.agent ?? "unknown"}`,
    `- Model: ${model}`,
    `- Directory: ${meta.directory ?? "unknown"}`,
    `- Written: ${now.toISOString()}`,
    `- Context estimate: ${tokens} / ${limit} tokens (${ratio})`,
    "",
  ]
  for (const name of HANDOFF_FIELDS) {
    const items = fields[name]
    lines.push(`## ${LABELS[name]}`, "")
    if (items.length === 0) {
      lines.push("_None recorded._", "")
    } else if (LIST_FIELDS.includes(name)) {
      for (const item of items) lines.push(`- ${item.replace(/\n+/g, " ")}`)
      lines.push("")
    } else {
      lines.push(items.join("\n\n"), "")
    }
  }
  return lines.join("\n")
}

/** The error code alone (`EACCES`, `ENOTDIR`): a refusal names no path. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && /^[A-Z]+$/.test(code) ? code : "error"
}

/** Removes the temporary file after a failed rename; a second failure here is not worth reporting. */
async function removeQuietly(deps: HandoffDeps, path: string): Promise<void> {
  try {
    await deps.fs.unlink?.(path)
  } catch {}
}

export async function writeHandoff(input: {
  raw: unknown
  meta: HandoffMeta
  options: Options
  deps: HandoffDeps
}): Promise<HandoffResult | HandoffFailure> {
  const normalized = normalizeHandoff(input.raw, input.options)
  if (!normalized.ok) return normalized
  const now = input.deps.now()
  const fileName = handoffFileName(now, input.meta.sessionID)
  const path = input.deps.path.join(input.options.outDir, fileName)
  const markdown = renderHandoff(input.meta, normalized.fields, now)
  const temp = `${path}.tmp-${now.getTime()}`
  try {
    await input.deps.fs.mkdir(input.options.outDir, { recursive: true })
    await input.deps.fs.writeFile(temp, markdown, { mode: 0o600 })
  } catch (error) {
    return { ok: false, error: `could not write the handoff (${errorCode(error)})` }
  }
  try {
    await input.deps.fs.rename(temp, path)
  } catch (error) {
    await removeQuietly(input.deps, temp)
    return { ok: false, error: `could not place the handoff (${errorCode(error)})` }
  }
  return {
    ok: true,
    path,
    fileName,
    redaction: { total: normalized.total, counts: normalized.counts, description: describeRedaction(normalized.counts) },
    fields: normalized.fields,
  }
}
