// Rotation, shared by the `session_rotate` tool and the wizard's RPC `rotate`: one gate, one archive step.
// Nothing here imports the SDK; the server wiring in index.ts injects the session client, the sentinel,
// the automation list, the options and the file system.
import { handoffProblem, inspectHandoff, type HandoffFileInfo } from "./handoff.ts"
import { sessionAlias } from "./sentinel.ts"
import type { Sentinel, Status } from "./sentinel.ts"
import type { Options } from "./options.ts"
import type { HandoffDeps, SessionInfoLike } from "./types.ts"

export interface RotateSessionClient {
  get(input: { sessionID: string }): Promise<SessionInfoLike>
  update(input: { sessionID: string; archived?: boolean | null }): Promise<void>
  instructions: { entry: { remove(input: { sessionID: string; key: string }): Promise<void> } }
}

/** Everything a rotation touches, injected so the gate runs without a server. */
export interface RotateDeps {
  session: RotateSessionClient
  sentinel: Sentinel
  /** The server's automation list (`ctx.experimental.automation.list`), when the server exposes it. */
  automations: { list(): Promise<unknown> } | undefined
  options: Options
  deps: HandoffDeps
  /** The handoff on record for a session, or the newest one on disk that names it (after a restart). */
  recordedHandoff(sessionID: string): Promise<{ path: string } | null>
  /** Removes the plugin's warning instruction; a no-op when `notify` is off. */
  clearWarning(sessionID: string): Promise<void>
  now(): number
}

export interface RotateInput {
  sessionID: string
  confirm?: unknown
  handoffPath?: unknown
  archive?: unknown
}

export interface RotateResult {
  /** True when the gate passed (archived, or a plan with `archive: false`); false on a refusal or failure. */
  ok: boolean
  archived: boolean
  /** True only when this call archived the session (false for a plan, a refusal, or an already archived session). */
  changed: boolean
  content: string
  handoffPath: string | null
  /** Automations whose target or creator session is this session. */
  automationIDs: string[]
  automationListError: boolean
}

/** A duration in the largest unit that keeps it above one: `40m`, `3h`, `2d`. */
export function agoText(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`
  return `${Math.round(ms / 86_400_000)}d`
}

/** One automation of the rotation list: its id, its name and its directory when the server reports them. */
export function automationLabel(row: { id?: unknown; name?: unknown; directory?: unknown }): string {
  const id = row.id === undefined || row.id === null ? "unknown" : String(row.id)
  const name = typeof row.name === "string" && row.name.trim() ? ` (${row.name.trim()})` : ""
  const directory = typeof row.directory === "string" && row.directory.trim() ? ` [${row.directory.trim()}]` : ""
  return `${id}${name}${directory}`
}

/** The automations of the server that point at `sessionID` (by target or as their creator). */
export async function automationsFor(deps: Pick<RotateDeps, "automations">, sessionID: string): Promise<{ ids: string[]; listError: boolean }> {
  try {
    const listed = await deps.automations?.list?.()
    const rows = Array.isArray(listed) ? listed : (listed as any)?.data
    if (!Array.isArray(rows)) throw new Error("unavailable")
    return { ids: rows.filter((row: any) => row?.action?.to?.session === sessionID || row?.sessionID === sessionID).map(automationLabel), listError: false }
  } catch {
    return { ids: [], listError: true }
  }
}

const METADATA_KEY = "opencode.session-handoff"

/** The successor session id the wizard recorded in the old session's metadata, or null. */
export function successorOf(session: SessionInfoLike | undefined): string | null {
  const metadata = session?.metadata
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null
  const own = (metadata as Record<string, unknown>)[METADATA_KEY]
  if (!own || typeof own !== "object" || Array.isArray(own)) return null
  const rotatedTo = (own as Record<string, unknown>).rotatedTo
  return typeof rotatedTo === "string" && rotatedTo.trim() ? rotatedTo.trim() : null
}

/**
 * Appends the `## Successor` footer to the session's handoff file after the archive is confirmed. Every
 * failure is a skip, never an error: the archive has already happened and must not be reported as failed
 * because of a footer. Returns null when the footer was written, or why it was skipped.
 */
async function appendSuccessorFooter(deps: HandoffDeps, outDir: string, handoffPath: string, successorID: string, archivedAt: number): Promise<string | null> {
  // The gate already checked this, but a rewrite is a new write: never touch a file outside the handoff directory.
  const root = outDir.endsWith(deps.path.sep) ? outDir : outDir + deps.path.sep
  if (!handoffPath.startsWith(root)) return "the handoff is outside the configured directory"
  let text: string
  try {
    text = await deps.fs.readFile(handoffPath)
  } catch {
    return "the handoff file could not be read"
  }
  if (text.includes(successorID)) return "the handoff already names the successor"
  // The section starts after a blank line, whether or not the file ends with one.
  const separator = text.endsWith("\n") || text === "" ? "\n" : "\n\n"
  const footer = `${separator}## Successor\n\n- Successor session: \`${successorID}\` (the old session was archived at ${new Date(archivedAt).toISOString()}).\n`
  const temp = `${handoffPath}.tmp-${archivedAt}-${Math.random().toString(36).slice(2, 10)}`
  try {
    await deps.fs.writeFile(temp, text + footer, { mode: 0o600 })
    await deps.fs.rename(temp, handoffPath)
  } catch {
    try { await deps.fs.unlink?.(temp) } catch {}
    return "the handoff file could not be rewritten"
  }
  return null
}

/**
 * The rotation gate, then the archive. The gate: `confirm:true`, a session that is not archived yet, a handoff
 * path inside `outDir` (the one on record, or the newest on disk), and that file read back: present, holding
 * text, naming this session, no older than `maxHandoffAgeMs`. Only then is anything archived, and the archive
 * is read back before success is reported.
 */
export async function rotateSession(deps: RotateDeps, input: RotateInput): Promise<RotateResult> {
  const sessionID = input.sessionID
  const refuse = (content: string): RotateResult => ({ ok: false, archived: false, changed: false, content, handoffPath: null, automationIDs: [], automationListError: false })
  if (!sessionID) return refuse("session_rotate refused: no session in tool context")
  if (input?.confirm !== true) return refuse("session_rotate refused: confirm:true is required")
  let current: SessionInfoLike | undefined
  try { current = await deps.session.get({ sessionID }) } catch {}
  if (current?.time?.archived) {
    return { ok: true, archived: true, changed: false, content: `session_rotate: this session is already archived (at ${new Date(current.time.archived).toISOString()}); nothing to do. Retarget automations manually.`, handoffPath: null, automationIDs: [], automationListError: false }
  }
  const path = deps.deps.path
  let handoffPath: string | null = deps.sentinel.handoffPath(sessionID)
  if (typeof input?.handoffPath === "string" && input.handoffPath.trim()) handoffPath = path.resolve(input.handoffPath.trim())
  if (!handoffPath) handoffPath = (await deps.recordedHandoff(sessionID))?.path ?? null
  if (!handoffPath) return refuse("session_rotate refused: write a handoff with session_handoff_write first")
  const root = deps.options.outDir.endsWith(path.sep) ? deps.options.outDir : deps.options.outDir + path.sep
  if (!handoffPath.startsWith(root)) return refuse("session_rotate refused: handoffPath must be inside the configured outDir")
  const info = await inspectHandoff(deps.deps, handoffPath)
  const now = deps.now()
  const problem = handoffProblem(info, now, deps.options.maxHandoffAgeMs)
  if (problem) {
    const why = problem === "stale" ? `older than ${agoText(deps.options.maxHandoffAgeMs)}` : problem
    return refuse(`session_rotate refused: the handoff file is ${why}; write a fresh handoff with session_handoff_write first`)
  }
  if (info.sessionID && info.sessionID !== sessionID) return refuse("session_rotate refused: the handoff file belongs to another session")
  const listed = await automationsFor(deps, sessionID)
  const automations = listed.listError ? "could not be listed (check manually)" : listed.ids.length > 0 ? listed.ids.join("; ") : "none found"
  if (input?.archive === false) {
    return { ok: true, archived: false, changed: false, content: `Rotation plan (not archived): handoff=${handoffPath}; automations pointing at this session=${automations}. Retarget automations manually, then call session_rotate with confirm:true.`, handoffPath, automationIDs: listed.ids, automationListError: listed.listError }
  }
  // The warning has done its job; it should not linger in an archived session.
  await deps.clearWarning(sessionID)
  try {
    await deps.session.update({ sessionID, archived: true })
  } catch {
    return { ok: false, archived: false, changed: false, content: "session_rotate failed: session.update(archived:true) errored; the session was not confirmed archived", handoffPath, automationIDs: listed.ids, automationListError: listed.listError }
  }
  let archived = false
  try {
    const after = await deps.session.get({ sessionID })
    archived = !!after?.time?.archived
  } catch {}
  if (!archived) return { ok: false, archived: false, changed: false, content: "session_rotate failed: archive was not confirmed; handoff kept", handoffPath, automationIDs: listed.ids, automationListError: listed.listError }
  deps.sentinel.forget(sessionID)
  // The archive is done; the footer is best-effort. A missing successor, an unreadable or already updated
  // file, or a failed write is a skip, never a failure of the rotation.
  const successor = successorOf(current)
  let footerNote: string
  if (!successor) {
    footerNote = "Successor footer skipped (no successor recorded in the session metadata)."
  } else {
    // A fresh reading of the clock: the footer names when the archive was confirmed, not when the gate started.
    const outcome = await appendSuccessorFooter(deps.deps, deps.options.outDir, handoffPath, successor, deps.now())
    footerNote = outcome === null ? "Successor footer written to the handoff." : `Successor footer skipped (${outcome}).`
  }
  return {
    ok: true,
    archived: true,
    changed: true,
    content: `Archived session (${sessionAlias(sessionID)}). Handoff=${handoffPath}. ${footerNote} Automations to retarget manually=${automations}.`,
    handoffPath,
    automationIDs: listed.ids,
    automationListError: listed.listError,
  }
}

/** The handoff line of a status: path, size, age, and whether it could still carry a rotation. */
export function handoffText(path: string | null, info: HandoffFileInfo | null, now: number, maxAgeMs: number): string {
  if (!path) return "none"
  if (!info || !info.exists) return `${path} (missing)`
  const parts: string[] = []
  if (info.size !== null) parts.push(`${info.size} bytes`)
  if (info.modifiedAt !== null) parts.push(`written ${agoText(now - info.modifiedAt)} ago`)
  const problem = handoffProblem(info, now, maxAgeMs)
  parts.push(problem ? `unusable: ${problem}` : "usable for rotation")
  return `${path} (${parts.join(", ")})`
}

export function statusText(status: Status, handoff: string, limit: string): string {
  const ratio = status.ratio === null ? "unknown" : `${Math.round(status.ratio * 100)}%`
  const calibration = status.calibration === null ? "none yet" : `x${status.calibration.toFixed(2)}`
  const source = {
    none: "no request measured yet",
    payload: "payload estimate only (the provider has not reported a step)",
    calibrated: "payload estimate scaled by the provider's prompt counts so far",
    provider: "the provider's last prompt count (larger than the estimate)",
  }[status.source]
  const lastRequest = status.lastSeenAt === null ? "never" : new Date(status.lastSeenAt).toISOString()
  return [
    `level=${status.level} tokens=${status.tokens ?? "unknown"} limit=${status.limit ?? "unknown"}${limit} ratio=${ratio} warnAt=${status.warnAt} criticalAt=${status.criticalAt} recommendation=${status.recommendation}`,
    `model=${status.model ?? "unknown"} notified=${status.notified} notify=${status.notify} observedInput=${status.observedInput ?? "unknown"}`,
    `estimate=${status.estimate ?? "unknown"} calibration=${calibration} source=${source} steps=${status.steps} lastRequest=${lastRequest}`,
    `handoff=${handoff} stepsSinceHandoff=${status.stepsSinceHandoff ?? "no handoff on record"}`,
  ].join("\n")
}

/** Whether a session's timestamps say it is idle: `idle` is set and not older than the last `busy` start. */
export function isIdle(time: { busy?: number; idle?: number } | undefined): boolean {
  if (!time || typeof time !== "object") return false
  return typeof time.idle === "number" && Number.isFinite(time.idle) && (typeof time.busy !== "number" || time.idle >= time.busy)
}

/** The structured status the wizard's overview shows, next to the tool's text. */
export interface SessionStatusView {
  sessionID: string
  title: string | null
  agent: string | null
  model: string | null
  directory: string | null
  archived: boolean
  idle: boolean
  level: Status["level"]
  ratio: number | null
  tokens: number | null
  limit: number | null
  recommendation: Status["recommendation"]
  handoff: {
    path: string | null
    exists: boolean
    size: number | null
    /** Modification time in milliseconds since the epoch, when the file system reports it. */
    modifiedAt: number | null
    /** The session the file names, when it is a handoff this plugin wrote. */
    sessionID: string | null
    /** Why it cannot carry a rotation (`missing`, `empty`, `stale`), or null when it can. */
    problem: "missing" | "empty" | "stale" | null
    /** No problem, and it names this session (or no session). */
    usable: boolean
    ageMs: number | null
  } | null
  text: string
}

export async function sessionStatus(
  deps: Pick<RotateDeps, "deps" | "options" | "recordedHandoff" | "now"> & { sentinel: Sentinel; session: RotateSessionClient },
  sessionID: string,
  /** The note `statusText` appends to `limit=` when the model list explains an unknown limit. */
  limitNote = "",
): Promise<SessionStatusView> {
  let session: SessionInfoLike & { agent?: string } | undefined
  try { session = await deps.session.get({ sessionID }) } catch {}
  const status = deps.sentinel.status(sessionID, deps.sentinel.isExempt(String(session?.agent ?? "")))
  const path = (await deps.recordedHandoff(sessionID))?.path ?? null
  const info = path ? await inspectHandoff(deps.deps, path) : null
  const now = deps.now()
  const problem = path && info ? handoffProblem(info, now, deps.options.maxHandoffAgeMs) : path ? ("missing" as const) : null
  const handoff = path
    ? {
        path,
        exists: !!info?.exists,
        size: info?.size ?? null,
        modifiedAt: info?.modifiedAt ?? null,
        sessionID: info?.sessionID ?? null,
        problem,
        usable: !problem && (!info?.sessionID || info.sessionID === sessionID),
        ageMs: info?.modifiedAt != null ? Math.max(0, now - info.modifiedAt) : null,
      }
    : null
  // The session's own key keeps the variant (`provider/id#variant`); limit lookups stay on the bare
  // provider/id (the sentinel never sees a variant), so nothing here feeds `#variant` into them.
  const model = session?.model?.id
    ? `${session.model.providerID ?? ""}/${session.model.id}${session.model.variant ? `#${session.model.variant}` : ""}`
    : status.model
  return {
    sessionID,
    title: session?.title ?? null,
    agent: session?.agent ?? null,
    model,
    directory: session?.location?.directory ?? null,
    archived: !!session?.time?.archived,
    // On 2.7.0 `time.busy` keeps the last run's start after the session went idle, so it alone says nothing;
    // the session is idle when an idle timestamp exists and is not older than that start.
    idle: isIdle(session?.time),
    level: status.level,
    ratio: status.ratio,
    tokens: status.tokens,
    limit: status.limit,
    recommendation: status.recommendation,
    handoff,
    text: statusText(status, handoffText(path, info, now, deps.options.maxHandoffAgeMs), limitNote),
  }
}
