// Plugin wiring with a mock @opencode/plugin and mock context: no server, credentials or network.
import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
      async get({ sessionID }: any) { return { ...(sessionInfo[sessionID] ?? { id: sessionID, location: { directory: "/work" } }), time: { archived: opts.hideArchived ? null : (archivedAt.get(sessionID) ?? null) } } },
      async update({ sessionID, archived }: any) { updates.push({ sessionID, archived }); if (archived) archivedAt.set(sessionID, 123); else archivedAt.delete(sessionID); sessionInfo[sessionID] = { ...(sessionInfo[sessionID] ?? { id: sessionID }), time: { archived: archivedAt.get(sessionID) ?? null } } },
      instructions: { entry: { async put({ key, value }: any) { entries.set(key, value) }, async remove({ key }: any) { entries.delete(key) } } },
      async prompt(input: any) { prompts.push(input); return { id: "msg_prompt" } },
    },
    command: { async transform(cb: any) { cb({ add(definition: any) { commands[definition.name] = definition } }); return { dispose() {} } } },
    tool: { async transform(cb: any) { cb({ add(tool: any) { tools[tool.name] = tool } }); return { dispose() {} } } },
    experimental: { automation: { async list() { return opts.automations ?? [] } } },
    event: { async *subscribe({ types, signal }: any) { subscribed = types; while (!signal.aborted) { while (events.length) yield events.shift()!; await new Promise((resolve) => setTimeout(resolve, 1)) } } },
  }
  const cleanup = await plugin.setup(ctx)
  cleanups.push(cleanup)
  const emit = async (type: string, data: Record<string, unknown>) => { events.push({ type, data }); await new Promise((resolve) => setTimeout(resolve, 15)) }
  const run = (name: string, input: any, sessionID = "ses_test_123456", agent = opts.agent ?? "build") =>
    tools[name].execute(input, { sessionID, agent, messageID: "msg_x", id: "call_x", signal: new AbortController().signal })
  return { hooks, tools, lines, entries, updates, commands, prompts, sessionInfo, run, cleanup, dir, emit, subscribed: () => subscribed }
}

describe("plugin wiring", () => {
  test("defines plugin, registers context hook and three tools, logs active", async () => {
    const f = await load()
    expect(plugin.id).toBe("opencode.session-handoff")
    expect(typeof f.hooks.context).toBe("function")
    expect(Object.keys(f.tools).sort()).toEqual(["session_handoff_status", "session_handoff_write", "session_rotate"])
    expect(f.lines[0]).toContain("active")
    expect(f.lines[1]).toBeUndefined()
  })
  test("registers the /rotate slash command and sends the rotation policy instruction", async () => {
    const f = await load()
    expect(Object.keys(f.commands)).toEqual(["rotate"])
    expect(f.commands.rotate.description).toContain("rotate")
    await f.commands.rotate.execute({ sessionID: "ses_test_123456", prompt: { text: "opencode-go/glm-5.4", parts: [] }, delivery: "queue" })
    expect(f.prompts.length).toBe(1)
    expect(f.prompts[0].sessionID).toBe("ses_test_123456")
    expect(f.prompts[0].delivery).toBe("queue")
    expect(f.prompts[0].text).toContain("/rotate opencode-go/glm-5.4")
    expect(f.prompts[0].text).toContain("session_handoff_write")
    expect(f.prompts[0].text).toContain("Create a fresh replacement session")
    expect(f.prompts[0].text).toContain("PATCH /api/experimental/automation/{id}")
    expect(f.prompts[0].text).toContain("session IDs quoted inside automation prompts")
    await f.commands.rotate.execute({ sessionID: "ses_test_123456", prompt: { text: "" }, delivery: "queue" })
    expect(f.prompts[1].text).toContain("the same agent and model")
    // The shape the server hands a command's execute on 2.7.0: prompt without parts, delivery defaults to steer.
    await f.commands.rotate.execute({ sessionID: "ses_test_123456", prompt: { text: "" }, delivery: "steer" })
    expect(f.prompts[2]).toEqual({ sessionID: "ses_test_123456", text: f.prompts[1].text, delivery: "steer" })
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
})
