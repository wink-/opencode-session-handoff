// The OpenCode V2 server plugin: context sentinel, structured handoff tools and explicit confirmed rotation.
import { Plugin } from "@opencode/plugin"
import { mkdir, writeFile, readFile, rename, unlink, stat } from "node:fs/promises"
import { homedir } from "node:os"
import * as nodePath from "node:path"
import { validateOptions, type Options } from "./src/options.ts"
import { estimateContext, LimitCache } from "./src/estimate.ts"
import { Sentinel, INSTRUCTION_KEY, sessionAlias } from "./src/sentinel.ts"
import { writeHandoff } from "./src/handoff.ts"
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
  },
  path: nodePath,
  now: () => new Date(),
}

const SYSTEM = "You are an OpenCode session nearing its context limit. Write a concise structured handoff before rotating: goal, state, decisions, evidence (paths/commands), open questions, next steps. Never include secrets, tokens or passwords."

function statusText(status: ReturnType<Sentinel["status"]>, handoffPath: string | null): string {
  const ratio = status.ratio === null ? "unknown" : `${Math.round(status.ratio * 100)}%`
  return [
    `level=${status.level} tokens=${status.tokens ?? "unknown"} limit=${status.limit ?? "unknown"} ratio=${ratio} warnAt=${status.warnAt} criticalAt=${status.criticalAt} recommendation=${status.recommendation}`,
    `model=${status.model ?? "unknown"} notified=${status.notified} observedInput=${status.observedInput ?? "unknown"}`,
    `handoff=${handoffPath ?? "none"}`,
  ].join("\n")
}

function schemaField(): Record<string, unknown> {
  return { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] }
}

export default Plugin.define({
  id: "opencode.session-handoff",
  async setup(ctx) {
    const context = ctx as unknown as AnyContext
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
            types: ["session.step.ended", "session.archived", "session.deleted"],
            signal: controller.signal,
          })) {
            const data = (event.data ?? {}) as Record<string, unknown>
            const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
            if (!sessionID) continue
            if (event.type === "session.step.ended") {
              const tokens = data.tokens as SessionTokens | undefined
              if (tokens && typeof tokens === "object") sentinel.noteStep(sessionID, tokens)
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
              return { content: statusText(status, sentinel.handoffPath(sessionID)) }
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
              let handoffPath: string | null = sentinel.handoffPath(sessionID)
              if (typeof input?.handoffPath === "string" && input.handoffPath.trim()) handoffPath = nodePath.resolve(input.handoffPath.trim())
              if (!handoffPath) return { content: "session_rotate refused: write a handoff with session_handoff_write first" }
              const root = options.outDir.endsWith(nodePath.sep) ? options.outDir : options.outDir + nodePath.sep
              if (!handoffPath.startsWith(root)) return { content: "session_rotate refused: handoffPath must be inside the configured outDir" }
              let exists = false
              try { exists = (await stat(handoffPath)).isFile() } catch {}
              if (!exists) return { content: "session_rotate refused: handoff file does not exist" }
              let automationIDs: string[] = []
              let automationListError = false
              try {
                const listed = await context.experimental?.automation?.list?.()
                const rows = Array.isArray(listed) ? listed : (listed as any)?.data
                if (!Array.isArray(rows)) throw new Error("unavailable")
                automationIDs = rows
                  .filter((row: any) => row?.action?.to?.session === sessionID || row?.sessionID === sessionID)
                  .map((row: any) => String(row?.id ?? "unknown"))
              } catch {
                automationListError = true
              }
              const automations = automationListError ? "could not be listed (check manually)" : automationIDs.length > 0 ? automationIDs.join(", ") : "none found"
              if (input?.archive === false) {
                return { content: `Rotation plan (not archived): handoff=${handoffPath}; automations pointing at this session=${automations}. Retarget automations manually, then call session_rotate with confirm:true.` }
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

    log("active", { warnAt: options.warnAt, criticalAt: options.criticalAt, notify: options.notify, exempt: options.exemptAgents.length })
    return async () => {
      controller.abort()
      for (const registration of registrations) { try { await registration.dispose?.() } catch {} }
    }
  },
})
