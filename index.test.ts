// Plugin wiring with a mock @opencode/plugin and mock context: no server, credentials or network.
import { afterEach, describe, expect, mock, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const definitions: any[] = []
mock.module("@opencode/plugin", () => ({ Plugin: { define(definition: any) { definitions.push(definition); return definition } } }))
const plugin = (await import("./index.ts")).default as any

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "session-handoff-idx-")); dirs.push(d); return d }

async function load(rawOptions?: Record<string, unknown>, opts: { limits?: number | null; automations?: any[]; agent?: string; hideArchived?: boolean } = {}) {
  const hooks: Record<string, (event: any) => any> = {}
  const tools: Record<string, any> = {}
  const lines: string[] = []
  const entries = new Map<string, string>()
  const updates: any[] = []
  const commands: Record<string, any> = {}
  const rpc: { definition: any; handlers: Record<string, (input: any) => any>; disposed?: boolean } = { definition: null, handlers: {} }
  const prompts: any[] = []
  const archivedAt = new Map<string, number>()
  const sessionInfo: Record<string, any> = {
    ses_test_123456: { id: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, location: { directory: "/work" }, time: { created: 1 } },
  }
  const dir = typeof rawOptions?.outDir === "string" ? rawOptions.outDir : tempDir()
  // The server's event stream, fed by `emit` and read by the plugin's subscriber.
  const events: Array<{ type: string; data?: Record<string, unknown> }> = []
  const options = { outDir: dir, log: (line: string) => lines.push(line), ...rawOptions }
  let subscribed: string[] | undefined
  const ctx: any = {
    options,
    location: { directory: "/work" },
    model: { async list() { return { data: [{ providerID: "p", id: "m", limit: { context: opts.limits === undefined ? 1000 : opts.limits ?? undefined } }] } } },
    session: {
      async hook(name: string, handler: any) { hooks[name] = handler; return { dispose() {} } },
      // `time` keeps the busy/idle timestamps a test sets, as the server does; only `archived` is derived.
      async get({ sessionID }: any) { return { ...(sessionInfo[sessionID] ?? { id: sessionID, location: { directory: "/work" } }), time: { ...(sessionInfo[sessionID]?.time ?? {}), archived: opts.hideArchived ? null : (archivedAt.get(sessionID) ?? null) } } },
      async update({ sessionID, archived }: any) { updates.push({ sessionID, archived }); if (archived) archivedAt.set(sessionID, 123); else archivedAt.delete(sessionID); sessionInfo[sessionID] = { ...(sessionInfo[sessionID] ?? { id: sessionID }), time: { archived: archivedAt.get(sessionID) ?? null } } },
      instructions: { entry: { async put({ key, value }: any) { entries.set(key, value) }, async remove({ key }: any) { entries.delete(key) } } },
      async prompt(input: any) { prompts.push(input); return { id: "msg_prompt" } },
    },
    command: { async transform(cb: any) { cb({ add(definition: any) { commands[definition.name] = definition } }); return { dispose() {} } } },
    rpc: { async register(definition: any, handlers: Record<string, (input: any) => any>) { rpc.definition = definition; rpc.handlers = handlers; return { dispose() { rpc.disposed = true } } } },
    tool: { async transform(cb: any) { cb({ add(tool: any) { tools[tool.name] = tool } }); return { dispose() {} } } },
    experimental: { automation: { async list() { return opts.automations ?? [] } } },
    event: { async *subscribe({ types, signal }: any) { subscribed = types; while (!signal.aborted) { while (events.length) yield events.shift()!; await new Promise((resolve) => setTimeout(resolve, 1)) } } },
  }
  const cleanup = await plugin.setup(ctx)
  cleanups.push(cleanup)
  const emit = async (type: string, data: Record<string, unknown>) => { events.push({ type, data }); await new Promise((resolve) => setTimeout(resolve, 15)) }
  const run = (name: string, input: any, sessionID = "ses_test_123456", agent = opts.agent ?? "build") =>
    tools[name].execute(input, { sessionID, agent, messageID: "msg_x", id: "call_x", signal: new AbortController().signal })
  const rpcCall = (method: string, input: any) => rpc.handlers[method](input)
  return { hooks, tools, lines, entries, updates, commands, prompts, sessionInfo, run, cleanup, dir, emit, rpc, rpcCall, subscribed: () => subscribed }
}

/** The JSON-schema keywords the RPC schemas use: enough to prove that what a handler returns satisfies the
 * schema the plugin registers. The server validates RPC outputs just as strictly (a stray top-level `usable`
 * in `required` made `status` fail with rpc.invalid_output on 2.7.0). Returns the first problem, or null. */
function schemaProblem(schema: any, value: unknown, path = "$"): string | null {
  if (!schema || typeof schema !== "object") return null
  if ("anyOf" in schema) {
    const problems = (schema.anyOf as any[]).map((option) => schemaProblem(option, value, path))
    return problems.every(Boolean) ? `${path}: matches none of anyOf (${problems.filter(Boolean).join("; ")})` : null
  }
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
  const types: string[] = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type]
  if (types.length) {
    const fine = types.some((type) => type === actual || (type === "integer" && actual === "number" && Number.isInteger(value)))
    if (!fine) return `${path}: expected ${types.join("|")}, got ${actual}`
  }
  if (actual === "object") {
    const object = value as Record<string, unknown>
    for (const key of schema.required ?? []) if (!(key in object)) return `${path}: missing required key ${key}`
    for (const [key, sub] of Object.entries<any>(schema.properties ?? {})) {
      if (key in object) {
        const problem = schemaProblem(sub, object[key], `${path}.${key}`)
        if (problem) return problem
      }
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(object).filter((key) => !(key in (schema.properties ?? {})))
      if (extra.length) return `${path}: unexpected keys ${extra.join(", ")}`
    }
  }
  if (actual === "array" && schema.items) {
    const items = value as unknown[]
    for (let i = 0; i < items.length; i++) {
      const problem = schemaProblem(schema.items, items[i], `${path}[${i}]`)
      if (problem) return problem
    }
  }
  return null
}

describe("plugin wiring", () => {
  test("defines plugin, registers context hook, three tools and the wizard RPC, no server command, logs active", async () => {
    const f = await load()
    expect(plugin.id).toBe("opencode.session-handoff")
    expect(typeof f.hooks.context).toBe("function")
    expect(Object.keys(f.tools).sort()).toEqual(["session_handoff_status", "session_handoff_write", "session_rotate"])
    // A server command named `rotate` would shadow the Desktop wizard's `/rotate` (server commands win in the composer).
    expect(Object.keys(f.commands)).toEqual([])
    expect(f.rpc.definition.id).toBe("opencode.session-handoff")
    expect(Object.keys(f.rpc.definition.methods).sort()).toEqual(["policy", "rotate", "status"])
    expect(f.rpc.definition.methods.rotate.input.required).toEqual(["sessionID", "confirm"])
    expect(Object.keys(f.rpc.handlers).sort()).toEqual(["policy", "rotate", "status"])
    expect(f.lines[0]).toContain("active")
    expect(f.lines[1]).toBeUndefined()
    await f.cleanup()
    expect(f.rpc.disposed).toBe(true)
  })
  test("policy RPC hands out the handoff prompt and a filled replacement prompt", async () => {
    const f = await load()
    const bare = await f.rpcCall("policy", {})
    expect(bare.handoffPrompt).toContain("session_handoff_status")
    expect(bare.handoffPrompt).toContain("session_handoff_write")
    expect(bare.handoffPrompt).toContain("Never include secrets")
    expect(bare.handoffPrompt).toContain("Reply with the handoff file path only")
    expect(bare.handoffPrompt).not.toContain("session_rotate")
    expect(bare.handoffPrompt).toContain("Do not create sessions, change automations or archive anything")
    expect(bare.replacementPrompt).toContain("{{handoffPath}}")
    expect(bare.replacementPrompt).toContain("{{oldAlias}}")
    expect(bare.replyPrefix).toBe("Ready: ")
    // The server's clock travels with the policy, so the wizard judges "written after the click" on one clock.
    expect(Math.abs(bare.now - Date.now())).toBeLessThan(5000)
    expect(f.rpc.definition.methods.policy.output.required).toContain("now")
    const targeted = await f.rpcCall("policy", { target: "prov/chat" })
    expect(targeted.handoffPrompt).toContain("(prov/chat)")
    expect(targeted.replacementPrompt).toBe(bare.replacementPrompt)
    const filled = await f.rpcCall("policy", { target: "prov/chat", handoffPath: "/h/2026-01-01-handoff.md", sessionID: "ses_test_123456" })
    expect(filled.replacementPrompt).not.toContain("{{")
    expect(filled.replacementPrompt).toContain("Read the handoff at /h/2026-01-01-handoff.md first")
    expect(filled.replacementPrompt).toContain("Ready: /h/2026-01-01-handoff.md")
    expect(filled.replacementPrompt).toContain("replacement for session s-996821")
    expect(filled.replacementPrompt).not.toContain("ses_test_123456")
    expect(filled.replacementPrompt).toContain("Verify the repository and operations state")
    expect(filled.replacementPrompt).toContain("next_steps")
    // The replacement records the id in the daybook and session map, never in the handoff file: the server
    // appends the successor line when the old session is archived.
    expect(filled.replacementPrompt).toContain("Record the new session id in the daybook and session map")
    expect(filled.replacementPrompt).toContain("Do not edit the handoff file")
  })
  test("status RPC returns the structured view with the tool's text", async () => {
    const f = await load({}, { limits: null })
    await expect(f.rpcCall("status", {})).rejects.toThrow(/requires sessionID/)
    const empty = await f.rpcCall("status", { sessionID: "ses_test_123456" })
    expect(empty.sessionID).toBe("ses_test_123456")
    expect(empty.title).toBeNull()
    expect(empty.model).toBe("p/m")
    expect(empty.directory).toBe("/work")
    expect(empty.handoff).toBeNull()
    expect(empty.text).toContain("handoff=none")
    expect(empty.ratio).toBeNull()
    expect(empty.level).toBe("ok")
    expect(empty.recommendation).toBe("none")
    expect(empty.text).toContain("limit=unknown")
    expect(empty.text).toContain("recommendation=none")
    // 2.7.0 keeps `time.busy` (the last run's start) after the session went idle: idle is the later timestamp.
    expect(empty.idle).toBe(false)
    f.sessionInfo.ses_test_123456.time = { created: 1, updated: 3, busy: 1000, idle: 2000 }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).idle).toBe(true)
    f.sessionInfo.ses_test_123456.time = { created: 1, updated: 3, busy: 2000, idle: 1000 }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).idle).toBe(false)
    f.sessionInfo.ses_test_123456.time = { created: 1, updated: 3, busy: 2000 }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).idle).toBe(false)
    f.sessionInfo.ses_test_123456.time = { created: 1, updated: 3, idle: 2000 }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).idle).toBe(true)
    f.sessionInfo.ses_test_123456.time = { created: 1, updated: 3 }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).idle).toBe(false)
    delete f.sessionInfo.ses_test_123456.time
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const status = await f.rpcCall("status", { sessionID: "ses_test_123456" })
    expect(status.handoff.path).toMatch(/-handoff\.md$/)
    expect(status.handoff.exists).toBe(true)
    expect(status.handoff.usable).toBe(true)
    expect(status.handoff.problem).toBeNull()
    expect(status.handoff.size).toBeGreaterThan(0)
    expect(status.handoff.ageMs).toBeGreaterThanOrEqual(0)
    expect(status.handoff.sessionID).toBe("ses_test_123456")
    expect(status.text).toContain("usable for rotation")
    const stale = await load({ maxHandoffAgeMs: 1 })
    await stale.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const file = stale.dir
    const { utimesSync } = await import("node:fs")
    const path = (await stale.rpcCall("status", { sessionID: "ses_test_123456" })).handoff.path
    const past = new Date(Date.now() - 1000)
    utimesSync(path, past, past)
    const view = await stale.rpcCall("status", { sessionID: "ses_test_123456" })
    expect(view.handoff.usable).toBe(false)
    expect(view.handoff.problem).toBe("stale")
    expect(view.text).toContain("unusable: stale")
    expect(file).toBe(stale.dir)
  })
  test("status names the model variant; sentinel and limit lookups stay on the bare id", async () => {
    const f = await load()
    f.sessionInfo.ses_test_123456.model = { providerID: "p", id: "m", variant: "high" }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).model).toBe("p/m#high")
    // The context hook may carry a variant: the limit is still found on provider/id, and the tool text
    // keeps the sentinel's variant-free key.
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m", variant: "high" }, system: [{ type: "text", text: "x".repeat(400) }], messages: [], tools: {} })
    const after = await f.rpcCall("status", { sessionID: "ses_test_123456" })
    expect(after.model).toBe("p/m#high")
    expect(after.limit).toBe(1000)
    expect(after.text).toContain("model=p/m")
    // Without a variant the key stays bare.
    f.sessionInfo.ses_test_123456.model = { providerID: "p", id: "m" }
    expect((await f.rpcCall("status", { sessionID: "ses_test_123456" })).model).toBe("p/m")
  })
  test("the rotation appends a successor footer, skips it cleanly, and stays idempotent", async () => {
    // Written: the wizard recorded the successor in the old session's metadata before the rotation.
    const dir = tempDir()
    const f = await load({ outDir: dir })
    f.sessionInfo.ses_test_123456.metadata = { "opencode.session-handoff": { rotatedTo: "ses_test_new000009" } }
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const path = (await f.run("session_handoff_status", {})).content.match(/handoff=(\S+)/)![1]
    const started = Date.now()
    const done = await f.run("session_rotate", { confirm: true })
    expect(done.content).toContain("Archived session")
    expect(done.content).toContain("Successor footer written to the handoff")
    const md = readFileSync(path, "utf-8")
    expect(md).toContain("## Successor")
    expect(md).toContain("- Successor session: `ses_test_new000009` (the old session was archived at ")
    const stamped = /archived at (\d{4}-\d{2}-\d{2}T\S+?)\)/.exec(md)![1]
    expect(Date.parse(stamped)).toBeGreaterThanOrEqual(started - 1000)
    // Skipped without error when the metadata names no successor.
    const g = await load({ outDir: tempDir() })
    await g.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const gpath = (await g.run("session_handoff_status", {})).content.match(/handoff=(\S+)/)![1]
    expect((await g.run("session_rotate", { confirm: true, archive: false })).content).not.toContain("Successor")
    const plain = await g.run("session_rotate", { confirm: true })
    expect(plain.content).toContain("Archived session")
    expect(plain.content).toContain("Successor footer skipped (no successor recorded in the session metadata)")
    expect(readFileSync(gpath, "utf-8")).not.toContain("## Successor")
    // Idempotent: a rotation that runs against a handoff already carrying the footer skips it again.
    const h = await load({ outDir: dir })
    h.sessionInfo.ses_test_123456.metadata = { "opencode.session-handoff": { rotatedTo: "ses_test_new000009" } }
    const again = await h.run("session_rotate", { confirm: true, handoffPath: path })
    expect(again.content).toContain("Archived session")
    expect(again.content).toContain("Successor footer skipped (the handoff already names the successor)")
    const reread = readFileSync(path, "utf-8")
    expect(reread.split("## Successor").length - 1).toBe(1)
    expect((reread.match(/ses_test_new000009/g) ?? []).length).toBe(1)
    // A footer that cannot be written never fails the archive.
    const k = await load({ outDir: tempDir() })
    k.sessionInfo.ses_test_123456.metadata = { "opencode.session-handoff": { rotatedTo: "ses_test_new000009" } }
    await k.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const kpath = (await k.run("session_handoff_status", {})).content.match(/handoff=(\S+)/)![1]
    chmodSync(dirname(kpath), 0o500)
    try {
      const unwritable = await k.run("session_rotate", { confirm: true })
      expect(unwritable.content).toContain("Archived session")
      expect(unwritable.content).toContain("Successor footer skipped")
      expect(k.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
    } finally {
      chmodSync(dirname(kpath), 0o700)
    }
  })
  test("rotate RPC runs the same gate and archive as the tool for an explicit session id", async () => {
    const f = await load({}, { automations: [{ id: "aut_1", name: "nightly", directory: "/work", action: { type: "prompt", prompt: "ping ses_test_123456", to: { session: "ses_test_123456" } } }, { id: "aut_other", action: { to: { session: "ses_other" } } }] })
    expect((await f.rpcCall("rotate", { sessionID: "ses_test_123456" })).content).toContain("confirm:true is required")
    expect((await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: false })).content).toContain("confirm:true is required")
    expect((await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true })).content).toContain("write a handoff")
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const path = (await f.rpcCall("status", { sessionID: "ses_test_123456" })).handoff.path
    const refused = await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true, handoffPath: "/etc/passwd" })
    expect(refused.ok).toBe(false)
    expect(refused.archived).toBe(false)
    expect(refused.content).toContain("must be inside the configured outDir")
    expect(f.updates.length).toBe(0)
    const done = await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true, handoffPath: path })
    expect(done.ok).toBe(true)
    expect(done.archived).toBe(true)
    expect(done.changed).toBe(true)
    expect(done.handoffPath).toBe(path)
    expect(done.automationIDs).toEqual(["aut_1 (nightly) [/work]"])
    expect(done.content).toContain("Archived session")
    expect(done.content).not.toContain("ses_test_123456")
    expect(f.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
    // The tool and the RPC share one state: a second call through either is idempotent.
    const again = await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true })
    expect(again.content).toContain("already archived")
    expect(again.changed).toBe(false)
    expect((await f.run("session_rotate", { confirm: true })).content).toContain("already archived")
    expect(f.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
    expect(f.lines.filter((line) => line === "rotated").length).toBe(1)
  })
  test("invalid options fail plugin setup", async () => {
    await expect(load({ warnAt: 2 })).rejects.toThrow(/warnAt/)
  })
  test("context hook warns once at warnAt, then critically, then clears below hysteresis", async () => {
    const f = await load()
    const big = "x".repeat(4 * 700)
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: big }], messages: [], tools: {} })
    expect(f.entries.get("session-handoff.sentinel")).toBeUndefined()
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 800) }], messages: [], tools: {} })
    const warn = f.entries.get("session-handoff.sentinel")
    expect(warn).toContain("session_handoff_write")
    expect(warn).not.toContain("CRITICAL")
    const before = f.lines.length
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 820) }], messages: [], tools: {} })
    expect(f.lines.length).toBe(before)
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 950) }], messages: [], tools: {} })
    expect(f.entries.get("session-handoff.sentinel")).toContain("CRITICAL")
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 100) }], messages: [], tools: {} })
    expect(f.entries.has("session-handoff.sentinel")).toBe(false)
  })
  test("exempt agent is skipped and notify:false never writes instructions", async () => {
    const f = await load({ exemptAgents: ["free"] }, { agent: "free" })
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "free", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 990) }], messages: [], tools: {} })
    expect(f.entries.size).toBe(0)
    const g = await load({ notify: false })
    await g.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 990) }], messages: [], tools: {} })
    expect(g.entries.size).toBe(0)
  })
  test("status tool reports estimate, thresholds and recommendation without full session id", async () => {
    const f = await load()
    const before = await f.run("session_handoff_status", {})
    expect(before.content).toContain("tokens=unknown")
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 800) }], messages: [], tools: {} })
    const after = await f.run("session_handoff_status", {})
    expect(after.content).toContain("level=warn")
    expect(after.content).toContain("ratio=81%")
    expect(after.content).toContain("recommendation=handoff-now")
    expect(after.content).not.toContain("ses_test_123456")
    const noSid = await f.tools.session_handoff_status.execute({}, {})
    expect(noSid.content).toContain("refused")
  })
  test("write tool validates input, redacts secrets, writes file and records path", async () => {
    const f = await load({ maxFieldChars: 500 })
    const bad = await f.run("session_handoff_write", { goal: "g", state: "s" })
    expect(bad.content).toContain("refused: next_steps")
    const res = await f.run("session_handoff_write", {
      goal: "Ship the plugin",
      state: "Built; token gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      next_steps: "Run eval",
      evidence: ["tests"],
    })
    expect(res.content).toContain("Wrote handoff")
    expect(res.content).toContain("redacted")
    const match = res.content.match(/Wrote handoff (\S+)/)
    expect(match).toBeTruthy()
    const path = match![1]
    const md = readFileSync(path, "utf-8")
    expect(md).toContain("Ship the plugin")
    expect(md).not.toContain("gho_")
    expect(md).toContain("## Next steps")
    const status = await f.run("session_handoff_status", {})
    expect(status.content).toContain(`handoff=${path}`)
  })
  test("write tool refuses cleanly when outDir cannot be written", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "file"), "x")
    const f = await load({ outDir: join(dir, "file", "nested") })
    const out = await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    expect(out.content).toContain("session_handoff_write refused")
    expect(out.content).toContain("ENOTDIR")
    expect(out.content).not.toContain(dir)
    await f.cleanup()
  })
  test("rotate requires confirm, handoff on record, file in outDir; plan vs archive", async () => {
    const f = await load({}, { automations: [{ id: "aut_1", action: { type: "prompt", to: { session: "ses_test_123456" } } }, { id: "aut_other", action: { to: { session: "ses_other" } } }] })
    expect((await f.run("session_rotate", { confirm: false })).content).toContain("confirm:true is required")
    expect((await f.run("session_rotate", { confirm: true })).content).toContain("write a handoff")
    expect((await f.run("session_rotate", { confirm: true, handoffPath: "/etc/passwd" })).content).toContain("must be inside the configured outDir")
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const plan = await f.run("session_rotate", { confirm: true, archive: false })
    expect(plan.content).toContain("Rotation plan (not archived)")
    expect(plan.content).toContain("aut_1")
    expect(plan.content).not.toContain("aut_other")
    expect(f.updates.length).toBe(0)
    const done = await f.run("session_rotate", { confirm: true })
    expect(done.content).toContain("Archived session")
    expect(done.content).toContain("aut_1")
    expect(done.content).not.toContain("ses_test_123456")
    expect(f.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
  })
  test("step-ended and compaction-ended events feed the sentinel; status explains the estimate", async () => {
    const f = await load()
    // Only names the server emits: 2.7.0 ignores an unknown event type with a single log line.
    expect(f.subscribed()).toEqual(["session.step.ended", "session.compaction.ended", "session.archived", "session.deleted"])
    const request = (tokens: number) => f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * tokens) }], messages: [], tools: {} })
    await request(700)
    const early = await f.run("session_handoff_status", {})
    expect(early.content).toContain("source=payload estimate only")
    expect(early.content).toContain("calibration=none yet")
    expect(early.content).toContain("handoff=none")
    // The provider counted the 700-token request as 800: the next request is scaled accordingly and floored.
    await f.emit("session.step.ended", { sessionID: "ses_test_123456", part: { tokens: { input: 800 } } })
    await request(700)
    const fed = await f.run("session_handoff_status", {})
    expect(fed.content).toContain("level=warn")
    expect(fed.content).toContain("observedInput=800")
    // 800 provider tokens over the 708-token estimate of the wrapped system text.
    expect(fed.content).toContain("calibration=x1.13")
    expect(fed.content).toContain("source=the provider's last prompt count")
    expect(fed.content).toContain("steps=1")
    // Compaction: the event drops the stale count and the smaller request clears the warning.
    await f.emit("session.compaction.ended", { sessionID: "ses_test_123456" })
    await request(300)
    expect(f.entries.has("session-handoff.sentinel")).toBe(false)
    const after = await f.run("session_handoff_status", {})
    expect(after.content).toContain("observedInput=unknown")
    expect(after.content).toContain("level=ok")
    // Another session's step, and an event without counts, change nothing.
    await f.emit("session.step.ended", { sessionID: "ses_other", tokens: { input: 999999 } })
    await f.emit("session.step.ended", { sessionID: "ses_test_123456" })
    expect((await f.run("session_handoff_status", {})).content).toBe(after.content)
  })
  test("status explains an unknown limit and an unusable handoff", async () => {
    const f = await load({}, { limits: null })
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const path = (await f.run("session_handoff_status", {})).content.match(/handoff=(\S+)/)![1]
    const good = await f.run("session_handoff_status", {})
    expect(good.content).toMatch(/handoff=\S+ \(\d+ bytes, written \d+s ago, usable for rotation\)/)
    expect(good.content).toContain("stepsSinceHandoff=0")
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(400) }], messages: [], tools: {} })
    const unknown = await f.run("session_handoff_status", {})
    expect(unknown.content).toContain("limit=unknown (the model is not in the model list, so no ratio can be computed)")
    expect(unknown.content).toContain("recommendation=unknown-limit")
    expect(unknown.content).toContain("stepsSinceHandoff=1")
    rmSync(path)
    expect((await f.run("session_handoff_status", {})).content).toContain("handoff=" + path + " (missing)")
    expect((await f.run("session_rotate", { confirm: true })).content).toContain("the handoff file is missing")
    expect(f.updates.length).toBe(0)
  })
  test("rotate refuses an empty, stale or foreign handoff and removes the warning when it archives", async () => {
    const dir = tempDir()
    const f = await load({ outDir: dir }, { automations: [{ id: "aut_1", name: "nightly", directory: "/work", action: { to: { session: "ses_test_123456" } } }] })
    await f.hooks.context({ sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, system: [{ type: "text", text: "x".repeat(4 * 800) }], messages: [], tools: {} })
    expect(f.entries.has("session-handoff.sentinel")).toBe(true)
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const path = (await f.run("session_handoff_status", {})).content.match(/handoff=(\S+)/)![1]
    const past = new Date(Date.now() - 3 * 86_400_000)
    utimesSync(path, past, past)
    const stale = await f.run("session_rotate", { confirm: true })
    expect(stale.content).toContain("the handoff file is older than 1d")
    expect(f.updates.length).toBe(0)
    utimesSync(path, new Date(), new Date())
    writeFileSync(path, "  \n")
    expect((await f.run("session_rotate", { confirm: true })).content).toContain("the handoff file is empty")
    writeFileSync(path, "# Session handoff\n\n- Session: ses_other_000001\n")
    expect((await f.run("session_rotate", { confirm: true })).content).toContain("belongs to another session")
    writeFileSync(path, "# Session handoff\n\n- Session: ses_test_123456\n\n## Goal\n\nFresh enough.\n")
    const plan = await f.run("session_rotate", { confirm: true, archive: false })
    expect(plan.content).toContain("automations pointing at this session=aut_1 (nightly) [/work]")
    expect(f.entries.has("session-handoff.sentinel")).toBe(true)
    const done = await f.run("session_rotate", { confirm: true })
    expect(done.content).toContain("Archived session")
    expect(done.content).toContain("aut_1 (nightly) [/work]")
    expect(f.entries.has("session-handoff.sentinel")).toBe(false)
    // Idempotent: a second call changes nothing.
    const again = await f.run("session_rotate", { confirm: true, handoffPath: path })
    expect(again.content).toContain("already archived")
    expect(f.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
  })
  test("a handoff written before a restart is found again on disk", async () => {
    const dir = tempDir()
    const first = await load({ outDir: dir })
    const wrote = await first.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    expect(wrote.content).toContain("Wrote handoff")
    const path = wrote.content.match(/Wrote handoff (\S+)/)![1]
    await first.cleanup()
    const second = await load({ outDir: dir })
    const status = await second.run("session_handoff_status", {})
    expect(status.content).toContain(`handoff=${path} (`)
    expect(status.content).toContain("usable for rotation")
    const done = await second.run("session_rotate", { confirm: true })
    expect(done.content).toContain("Archived session")
    expect(done.content).toContain(path)
  })
  test("rotate reports failure when archive is not confirmed", async () => {
    const f = await load({}, { hideArchived: true })
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const res = await f.run("session_rotate", { confirm: true })
    expect(res.content).toContain("archive was not confirmed; handoff kept")
    expect(f.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
  })
  test("every RPC output satisfies the schema the plugin registers (the server validates outputs)", async () => {
    const f = await load({}, { automations: [{ id: "aut_1", name: "nightly", action: { to: { session: "ses_test_123456" } } }] })
    const output = (method: string) => f.rpc.definition.methods[method].output
    const check = (method: string, value: unknown) => expect(schemaProblem(output(method), value)).toBeNull()
    check("policy", await f.rpcCall("policy", {}))
    check("policy", await f.rpcCall("policy", { target: "prov/chat", handoffPath: "/h/2026-01-01-handoff.md", sessionID: "ses_test_123456" }))
    // No handoff yet: `handoff` is null and nothing else claims to be usable (a stray top-level `usable` in
    // `required` made the real server reject this answer with rpc.invalid_output on 2.7.0).
    const bare = await f.rpcCall("status", { sessionID: "ses_test_123456" })
    expect(bare.handoff).toBeNull()
    expect(bare).not.toHaveProperty("usable")
    check("status", bare)
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    check("status", await f.rpcCall("status", { sessionID: "ses_test_123456" }))
    check("rotate", await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: false }))
    check("rotate", await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true, archive: false }))
    check("rotate", await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true }))
    check("rotate", await f.rpcCall("rotate", { sessionID: "ses_test_123456", confirm: true }))
  })
})
