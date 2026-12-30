// The OpenCode V2 server plugin: context sentinel, structured handoff tools and explicit confirmed rotation.
import { Plugin } from "@opencode/plugin"
import { mkdir, writeFile, readFile, rename, unlink, stat, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import * as nodePath from "node:path"
import { validateOptions, type Options } from "./src/options.ts"
import { estimateContext, LimitCache } from "./src/estimate.ts"
import { Sentinel, INSTRUCTION_KEY, sessionAlias } from "./src/sentinel.ts"
import { findLatestHandoff, handoffProblem, inspectHandoff, writeHandoff, type HandoffFileInfo } from "./src/handoff.ts"
import type { ContextEvent, HandoffDeps, ServerEvent, SessionInfoLike, SessionTokens, ToolExecutorContext } from "./src/types.ts"

type AnyContext = {
  options?: unknown
  location?: { directory?: string }
  model: { list(input?: { types?: string[] }): Promise<unknown> }
  session: {
    get(input: { sessionID: string }): Promise<SessionInfoLike>
    update(input: { sessionID: string; archived?: boolean | null; title?: string }): Promise<void>
    instructions: { entry: { put(input: { sessionID: string; key: string; value: string }): Promise<void>; remove(input: { sessionID: string; key: string }): Promise<void> } }
    hook(name: string, handler: (event: any) => any): Promise<{ dispose?: () => void | Promise<void> }>
  }
  event?: { subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<ServerEvent> }
  tool?: { transform(callback: (editor: { add(tool: any): void }) => void): Promise<{ dispose?: () => void | Promise<void> }> }
  command?: { transform(callback: (editor: { add(definition: any): void }) => void): Promise<{ dispose?: () => void | Promise<void> }> }
  experimental?: { automation?: { list(): Promise<unknown> } }
}

const deps: HandoffDeps = {
  fs: {
    mkdir: (path, options) => mkdir(path, options),
    writeFile: (path, data, options) => writeFile(path, data, { encoding: "utf-8", mode: options?.mode }),
    rename: (oldPath, newPath) => rename(oldPath, newPath),
    unlink: (path) => unlink(path),
    readFile: (path) => readFile(path, "utf-8"),
    stat: (path) => stat(path),
    readFile: (path) => readFile(path, "utf-8"),
    readdir: (path) => readdir(path),
  },
  path: nodePath,
  now: () => new Date(),
}

const SYSTEM = "You are an OpenCode session nearing its context limit. Write a concise structured handoff before rotating: goal, state, decisions, evidence (paths/commands), open questions, next steps. Never include secrets, tokens or passwords."

function rotateInstruction(args: string): string {
  const target = args ? `the requested target "${args}" (verify it exists and its context window is large enough)` : "the same agent and model unless the handoff or user says otherwise"
  return [
    `The user ran /rotate${args ? " " + args : ""}. Execute the approved session-rotation policy now, without unrelated work.`,
    "1. Call session_handoff_status. If there is no usable handoff on record or state changed since it was written, call session_handoff_write with goal, state, decisions, evidence, open_questions and next_steps. Include: current model, target model, automation IDs/session references pointing at this session, open tasks/PRs and evidence paths. Never include secrets.",
    `2. Target: ${target}.`,
    "3. Create a fresh replacement session for the same agent with the target model, in this session's directory, with a first prompt that names the handoff file path and asks the new session to read it, verify repo/ops state, and continue next_steps.",
    "4. Retarget every reference to this session: each automation's action.to.session (PATCH /api/experimental/automation/{id}), session IDs quoted inside automation prompts (report targets), worker report targets and the ORACLE-STATE session map. Then record the new session ID in the handoff, daybook and ORACLE-STATE.",
    "5. Archive this session with session_rotate {confirm:true, handoffPath} only after the replacement is ready and retargeting is done. Verify the new session answers and report its session ID.",
    "Policy: planned model changes use handoff + fresh session, never a mid-task hot-swap; one main session is bound to one model.",
  ].join("\n")
}

/** One automation of the rotation list: its id, its name and its directory when the server reports them. */
function automationLabel(row: { id?: unknown; name?: unknown; directory?: unknown }): string {
  const id = row.id === undefined || row.id === null ? "unknown" : String(row.id)
  const name = typeof row.name === "string" && row.name.trim() ? ` (${row.name.trim()})` : ""
  const directory = typeof row.directory === "string" && row.directory.trim() ? ` [${row.directory.trim()}]` : ""
  return `${id}${name}${directory}`
}

/** A duration in the largest unit that keeps it above one: `40m`, `3h`, `2d`. */
function agoText(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`
  return `${Math.round(ms / 86_400_000)}d`
}

function limitNote(status: ReturnType<Sentinel["status"]>, limits: LimitCache): string {
  if (status.ratio !== null || status.model === null) return ""
  const reason = limits.explain(status.model === "" ? { providerID: "", id: "" } : { providerID: status.model.split("/")[0], id: status.model.split("/").slice(1).join("/") })
  return reason === "model-not-listed" ? " (the model is not in the model list, so no ratio can be computed)" : reason === "list-unavailable" ? " (the model list could not be read, so no ratio can be computed)" : ""
}

/** The handoff line of a status: path, size, age, and whether it could still carry a rotation. */
function handoffText(path: string | null, info: HandoffFileInfo | null, now: number, maxAgeMs: number): string {
  if (!path) return "none"
  if (!info || !info.exists) return `${path} (missing)`
  const parts: string[] = []
  if (info.size !== null) parts.push(`${info.size} bytes`)
  if (info.modifiedAt !== null) parts.push(`written ${agoText(now - info.modifiedAt)} ago`)
  const problem = handoffProblem(info, now, maxAgeMs)
  parts.push(problem ? `unusable: ${problem}` : "usable for rotation")
  return `${path} (${parts.join(", ")})`
}

function statusText(status: ReturnType<Sentinel["status"]>, handoff: string, limit: string): string {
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

function schemaField(): Record<string, unknown> {
  return { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] }
}

export default Plugin.define({
  id: "opencode.session-handoff",
  async setup(ctx) {
    const context = ctx as unknown as AnyContext
    /** The handoff on record for a session, or the newest one on disk that names it (after a server restart). */
    const recordedHandoff = async (sessionID: string): Promise<{ path: string } | null> => {
      const recorded = sentinel.handoffPath(sessionID)
      if (recorded) return { path: recorded }
      return findLatestHandoff(deps, options, sessionID)
    }
    const options: Options = validateOptions(context.options ?? {}, { path: nodePath, home: homedir() })
    const log = options.log
    const limits = new LimitCache(() => context.model.list({ types: ["chat"] }), options.limitCacheMs, () => Date.now())
    const sentinel = new Sentinel(options, (model) => limits.get(model))

    const registrations: Array<{ dispose?: () => void | Promise<void> }> = []
    const controller = new AbortController()

    registrations.push(
      await context.session.hook("context", async (event: ContextEvent) => {
        try {
          if (sentinel.isExempt(event.agent)) return
          const estimate = estimateContext(event, options.charsPerToken)
          const observation = await sentinel.observe({
            sessionID: event.sessionID,
            agent: event.agent,
            model: event.model,
            tokens: estimate.tokens,
            now: Date.now(),
          })
          if (!options.notify) return
          for (const action of observation.actions) {
            try {
              if (action.type === "notify") {
                await context.session.instructions.entry.put({ sessionID: event.sessionID, key: INSTRUCTION_KEY, value: action.text })
                log("notified", { level: action.level, ratio: Number(action.ratio.toFixed(3)) })
              } else {
                await context.session.instructions.entry.remove({ sessionID: event.sessionID, key: INSTRUCTION_KEY })
                log("cleared", { reason: action.reason })
              }
            } catch {
              log("instruction_error", { action: action.type })
            }
          }
        } catch {
          log("context_error")
        }
      }),
    )

    if (context.event?.subscribe) {
      void (async () => {
        try {
          for await (const event of context.event!.subscribe({
            // Event names the server emits (checked on 2.7.0): an unknown name is ignored with one log line,
            // which would silently disable that reset.
            types: ["session.step.ended", "session.compaction.ended", "session.archived", "session.deleted"],
            signal: controller.signal,
          })) {
            const data = (event.data ?? {}) as Record<string, unknown>
            const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
            if (!sessionID) continue
            if (event.type === "session.step.ended") {
              // The counts sit on the event, or on its step part.
              const tokens = (data.tokens ?? (data.part as { tokens?: SessionTokens } | undefined)?.tokens) as SessionTokens | undefined
              if (tokens && typeof tokens === "object") sentinel.noteStep(sessionID, tokens)
            } else if (event.type === "session.compaction.ended") {
              sentinel.noteCompacted(sessionID)
            } else if (event.type === "session.archived" || event.type === "session.deleted") {
              sentinel.forget(sessionID)
            }
          }
        } catch {
          if (!controller.signal.aborted) log("event_stream_error")
        }
      })()
    }

    if (context.tool?.transform) {
      registrations.push(
        await context.tool.transform((editor) => {
          editor.add({
            name: "session_handoff_write",
            description: "Write a structured local handoff for this session before rotation: goal, state, decisions, evidence, open questions and next steps. Secrets are redacted before writing.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                goal: schemaField(),
                state: schemaField(),
                decisions: schemaField(),
                evidence: schemaField(),
                open_questions: schemaField(),
                next_steps: schemaField(),
              },
              required: ["goal", "state", "next_steps"],
              additionalProperties: false,
            },
            execute: async (input: any, toolContext: ToolExecutorContext) => {
              const sessionID = toolContext?.sessionID
              if (!sessionID) return { content: "session_handoff_write refused: no session in tool context" }
              let session: SessionInfoLike | undefined
              try { session = await context.session.get({ sessionID }) } catch {}
              const current = sentinel.status(sessionID, sentinel.isExempt(String(toolContext?.agent ?? "")))
              const result = await writeHandoff({
                raw: input,
                meta: {
                  sessionID,
                  agent: toolContext?.agent ?? (session as any)?.agent,
                  model: (session as any)?.model ?? (current.model ? { providerID: current.model.split("/")[0], id: current.model.split("/").slice(1).join("/") } : undefined),
                  directory: session?.location?.directory ?? context.location?.directory,
                  tokens: current.tokens,
                  limit: current.limit,
                  ratio: current.ratio,
                },
                options,
                deps,
              })
              if (!result.ok) return { content: `session_handoff_write refused: ${result.error}` }
              sentinel.recordHandoff(sessionID, result.path, Date.now())
              log("handoff_written", { redacted: result.redaction.total })
              return { content: `Wrote handoff ${result.path} (${result.redaction.description}). Context recommendation=${current.recommendation}.` }
            },
          })
          editor.add({
            name: "session_handoff_status",
            description: "Show this session's estimated context fill, warning thresholds, last handoff and rotation recommendation.",
            options: { codemode: true },
            input: { type: "object", properties: {}, additionalProperties: false },
            execute: async (_input: any, toolContext: ToolExecutorContext) => {
              const sessionID = toolContext?.sessionID
              if (!sessionID) return { content: "session_handoff_status refused: no session in tool context" }
              const status = sentinel.status(sessionID, sentinel.isExempt(String(toolContext?.agent ?? "")))
              const path = (await recordedHandoff(sessionID))?.path ?? null
              const info = path ? await inspectHandoff(deps, path) : null
              return { content: statusText(status, handoffText(path, info, Date.now(), options.maxHandoffAgeMs), limitNote(status, limits)) }
            },
          })
          editor.add({
            name: "session_rotate",
            description: "Rotate this session: requires confirm:true and a handoff on record. Archives the session; lists automation IDs that must be retargeted manually (2.6.7 plugin API has no automation update method; the server HTTP/UI still can).",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                confirm: { type: "boolean" },
                handoffPath: { type: "string" },
                archive: { type: "boolean" },
              },
              required: ["confirm"],
              additionalProperties: false,
            },
            execute: async (input: any, toolContext: ToolExecutorContext) => {
              const sessionID = toolContext?.sessionID
              if (!sessionID) return { content: "session_rotate refused: no session in tool context" }
              if (input?.confirm !== true) return { content: "session_rotate refused: confirm:true is required" }
              let current: SessionInfoLike | undefined
              try { current = await context.session.get({ sessionID }) } catch {}
              if (current?.time?.archived) {
                return { content: `session_rotate: this session is already archived (at ${new Date(current.time.archived).toISOString()}); nothing to do. Retarget automations manually.` }
              }
              let handoffPath: string | null = sentinel.handoffPath(sessionID)
              if (typeof input?.handoffPath === "string" && input.handoffPath.trim()) handoffPath = nodePath.resolve(input.handoffPath.trim())
              if (!handoffPath) handoffPath = (await recordedHandoff(sessionID))?.path ?? null
              if (!handoffPath) return { content: "session_rotate refused: write a handoff with session_handoff_write first" }
              const root = options.outDir.endsWith(nodePath.sep) ? options.outDir : options.outDir + nodePath.sep
              if (!handoffPath.startsWith(root)) return { content: "session_rotate refused: handoffPath must be inside the configured outDir" }
              // The file is read back before anything is archived: it must be there, hold text, belong to this
              // session, and be no older than `maxHandoffAgeMs`.
              const info = await inspectHandoff(deps, handoffPath)
              const problem = handoffProblem(info, Date.now(), options.maxHandoffAgeMs)
              if (problem) {
                const why = problem === "stale" ? `older than ${agoText(options.maxHandoffAgeMs)}` : problem
                return { content: `session_rotate refused: the handoff file is ${why}; write a fresh handoff with session_handoff_write first` }
              }
              if (info.sessionID && info.sessionID !== sessionID) return { content: "session_rotate refused: the handoff file belongs to another session" }
              let automationIDs: string[] = []
              let automationListError = false
              try {
                const listed = await context.experimental?.automation?.list?.()
                const rows = Array.isArray(listed) ? listed : (listed as any)?.data
                if (!Array.isArray(rows)) throw new Error("unavailable")
                automationIDs = rows
                  .filter((row: any) => row?.action?.to?.session === sessionID || row?.sessionID === sessionID)
                  .map(automationLabel)
              } catch {
                automationListError = true
              }
              const automations = automationListError ? "could not be listed (check manually)" : automationIDs.length > 0 ? automationIDs.join("; ") : "none found"
              if (input?.archive === false) {
                return { content: `Rotation plan (not archived): handoff=${handoffPath}; automations pointing at this session=${automations}. Retarget automations manually, then call session_rotate with confirm:true.` }
              }
              // The warning has done its job; it should not linger in an archived session.
              if (options.notify) {
                try { await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }) } catch {}
              }
              try {
                await context.session.update({ sessionID, archived: true })
              } catch {
                return { content: "session_rotate failed: session.update(archived:true) errored; the session was not confirmed archived" }
              }
              let archived = false
              try {
                const after = await context.session.get({ sessionID })
                archived = !!after?.time?.archived
              } catch {}
              if (!archived) return { content: "session_rotate failed: archive was not confirmed; handoff kept" }
              sentinel.forget(sessionID)
              log("rotated")
              return { content: `Archived session (${sessionAlias(sessionID)}). Handoff=${handoffPath}. Automations to retarget manually=${automations}.` }
            },
          })
        }),
      )
    }

    // `/rotate [target model]`: the server calls execute with { sessionID, prompt: { text }, delivery } (2.7.0;
    // delivery defaults to steer). The command only sends the policy as a prompt; nothing rotates by itself.
    if (context.command?.transform) {
      const session = context.session as unknown as { prompt?: (input: any) => Promise<unknown> }
      if (typeof session.prompt === "function") {
        registrations.push(
          await context.command.transform((editor) => {
            editor.add({
              name: "rotate",
              description: "hand off this session and rotate to a fresh session (optional target model)",
              execute: async (input: any) => {
                const args = String(input?.prompt?.text ?? "").trim()
                await session.prompt!({
                  ...input.prompt,
                  sessionID: input.sessionID,
                  text: rotateInstruction(args),
                  delivery: input.delivery,
                })
              },
            })
          }),
        )
      }
    }

    log("active", { warnAt: options.warnAt, criticalAt: options.criticalAt, notify: options.notify, exempt: options.exemptAgents.length })
    return async () => {
      controller.abort()
      for (const registration of registrations) { try { await registration.dispose?.() } catch {} }
    }
  },
})
