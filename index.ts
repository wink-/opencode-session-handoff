// The OpenCode V2 server plugin: context sentinel, structured handoff tools and explicit confirmed rotation.
import { Plugin } from "@opencode/plugin"
import { mkdir, writeFile, readFile, rename, unlink, stat, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import * as nodePath from "node:path"
import { validateOptions, type Options } from "./src/options.ts"
import { estimateContext, LimitCache } from "./src/estimate.ts"
import { Sentinel, INSTRUCTION_KEY } from "./src/sentinel.ts"
import { findLatestHandoff, inspectHandoff, writeHandoff } from "./src/handoff.ts"
import { automationsFor, rotateSession, sessionStatus, type RotateDeps } from "./src/rotate.ts"
import { policy, type Policy } from "./src/policy.ts"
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
  rpc?: { register(definition: any, handlers: Record<string, (input: any, context?: any) => any>): Promise<{ dispose?: () => void | Promise<void> }> | { dispose?: () => void | Promise<void> } }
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

function limitNote(status: ReturnType<Sentinel["status"]>, limits: LimitCache): string {
  if (status.ratio !== null || status.model === null) return ""
  const reason = limits.explain(status.model === "" ? { providerID: "", id: "" } : { providerID: status.model.split("/")[0], id: status.model.split("/").slice(1).join("/") })
  return reason === "model-not-listed" ? " (the model is not in the model list, so no ratio can be computed)" : reason === "list-unavailable" ? " (the model list could not be read, so no ratio can be computed)" : ""
}

function schemaField(): Record<string, unknown> {
  return { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] }
}

const RPC_ID = "opencode.session-handoff"
const RPC_SESSION_INPUT = { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false }
const RPC_POLICY_INPUT = { type: "object", properties: { target: { type: "string" }, handoffPath: { type: "string" }, sessionID: { type: "string" } }, additionalProperties: false }
const RPC_ROTATE_INPUT = { type: "object", properties: { sessionID: { type: "string" }, confirm: { type: "boolean" }, handoffPath: { type: "string" } }, required: ["sessionID", "confirm"], additionalProperties: false }
const HANDOFF_VIEW = {
  type: "object",
  properties: {
    path: { type: "string" }, exists: { type: "boolean" }, size: { type: ["integer", "null"] }, modifiedAt: { type: ["number", "null"] },
    sessionID: { type: ["string", "null"] }, problem: { type: ["string", "null"] }, usable: { type: "boolean" }, ageMs: { type: ["number", "null"] },
  },
  required: ["path", "exists", "usable", "problem"],
}
const RPC_STATUS_OUTPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string" }, title: { type: ["string", "null"] }, agent: { type: ["string", "null"] }, model: { type: ["string", "null"] },
    directory: { type: ["string", "null"] }, archived: { type: "boolean" }, idle: { type: "boolean" }, level: { type: "string" },
    ratio: { type: ["number", "null"] }, tokens: { type: ["number", "null"] }, limit: { type: ["number", "null"] }, recommendation: { type: "string" },
    handoff: { anyOf: [HANDOFF_VIEW, { type: "null" }] }, text: { type: "string" },
  },
  required: ["sessionID", "level", "ratio", "handoff", "usable", "text"],
}
const RPC_POLICY_OUTPUT = {
  type: "object",
  properties: { handoffPrompt: { type: "string" }, replacementPrompt: { type: "string" }, replacementTemplate: { type: "string" }, replyPrefix: { type: "string" }, now: { type: "number" } },
  required: ["handoffPrompt", "replacementPrompt", "replyPrefix", "now"],
}
const RPC_ROTATE_OUTPUT = {
  type: "object",
  properties: { ok: { type: "boolean" }, archived: { type: "boolean" }, content: { type: "string" }, handoffPath: { type: ["string", "null"] }, automationIDs: { type: "array", items: { type: "string" } }, automationListError: { type: "boolean" } },
  required: ["ok", "archived", "content"],
}

/** The session an RPC call names: a non-empty string, or a refusal. */
function rpcSessionID(input: unknown, method: string): string {
  const id = (input as { sessionID?: unknown } | null | undefined)?.sessionID
  if (typeof id !== "string" || !id.trim()) throw new Error(`${method} requires sessionID`)
  return id.trim()
}

/** The agent a session runs as, for the sentinel's exemption; empty when the server does not say. */
async function rpcAgentOf(get: (input: { sessionID: string }) => Promise<SessionInfoLike>, sessionID: string): Promise<string> {
  try {
    const session = (await get({ sessionID })) as { agent?: unknown } | undefined
    return typeof session?.agent === "string" ? session.agent : ""
  } catch {
    return ""
  }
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
    const rotateDeps: RotateDeps = {
      session: context.session,
      sentinel,
      automations: context.experimental?.automation,
      options,
      deps,
      recordedHandoff,
      clearWarning: async (sessionID) => {
        if (!options.notify) return
        try { await context.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_KEY }) } catch {}
      },
      now: () => Date.now(),
    }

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
              const view = await sessionStatus(rotateDeps, sessionID, limitNote(sentinel.status(sessionID, sentinel.isExempt(String(toolContext?.agent ?? ""))), limits))
              return { content: view.text }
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
              const result = await rotateSession(rotateDeps, { sessionID, ...input })
              if (result.changed) log("rotated")
              return { content: result.content }
            },
          })
        }),
      )
    }

    // Server RPC for the Desktop wizard (gui/): `status` (structured context and handoff view plus the tool's
    // text), `policy` (the two prompts of a rotation, filled once the handoff path is known) and `rotate` (the
    // same gate and archive as the session_rotate tool, for an explicit session id).
    if (typeof context.rpc?.register === "function") {
      const rpcRegistration = await context.rpc.register(
        {
          id: RPC_ID,
          methods: {
            status: { input: RPC_SESSION_INPUT, output: RPC_STATUS_OUTPUT },
            policy: { input: RPC_POLICY_INPUT, output: RPC_POLICY_OUTPUT },
            rotate: { input: RPC_ROTATE_INPUT, output: RPC_ROTATE_OUTPUT },
          },
          events: {},
        },
        {
          status: async (input: any) => {
            const sessionID = rpcSessionID(input, "status")
            const agent = await rpcAgentOf(context.session.get.bind(context.session), sessionID)
            const status = sentinel.status(sessionID, sentinel.isExempt(agent))
            return sessionStatus(rotateDeps, sessionID, limitNote(status, limits))
          },
          policy: async (input: any) => policy({ target: input?.target, handoffPath: input?.handoffPath, sessionID: input?.sessionID }, Date.now()),
          rotate: async (input: any) => {
            const sessionID = rpcSessionID(input, "rotate")
            const result = await rotateSession(rotateDeps, { sessionID, confirm: input?.confirm, handoffPath: input?.handoffPath })
            if (result.changed) log("rotated")
            return result
          },
        },
      )
      registrations.push({ dispose: () => rpcRegistration?.dispose?.() })
    }

    log("active", { warnAt: options.warnAt, criticalAt: options.criticalAt, notify: options.notify, exempt: options.exemptAgents.length })
    return async () => {
      controller.abort()
      for (const registration of registrations) { try { await registration.dispose?.() } catch {} }
    }
  },
})
