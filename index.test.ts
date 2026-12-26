// Plugin wiring with a mock @opencode/plugin and mock context: no server, credentials or network.
import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const definitions: any[] = []
mock.module("@opencode/plugin", () => ({ Plugin: { define(definition: any) { definitions.push(definition); return definition } } }))
const plugin = (await import("./index.ts")).default as any

const dirs: string[] = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "session-handoff-idx-")); dirs.push(d); return d }

async function load(rawOptions?: Record<string, unknown>, opts: { limits?: number | null; automations?: any[]; agent?: string; hideArchived?: boolean } = {}) {
  const hooks: Record<string, (event: any) => any> = {}
  const tools: Record<string, any> = {}
  const lines: string[] = []
  const entries = new Map<string, string>()
  const updates: any[] = []
  const archivedAt = new Map<string, number>()
  const sessionInfo: Record<string, any> = {
    ses_test_123456: { id: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, location: { directory: "/work" }, time: { created: 1 } },
  }
  const dir = typeof rawOptions?.outDir === "string" ? rawOptions.outDir : tempDir()
  const options = { outDir: dir, log: (line: string) => lines.push(line), ...rawOptions }
  const ctx: any = {
    options,
    location: { directory: "/work" },
    model: { async list() { return { data: [{ providerID: "p", id: "m", limit: { context: opts.limits === undefined ? 1000 : opts.limits ?? undefined } }] } } },
    session: {
      async hook(name: string, handler: any) { hooks[name] = handler; return { dispose() {} } },
      async get({ sessionID }: any) { return { ...(sessionInfo[sessionID] ?? { id: sessionID, location: { directory: "/work" } }), time: { archived: opts.hideArchived ? null : (archivedAt.get(sessionID) ?? null) } } },
      async update({ sessionID, archived }: any) { updates.push({ sessionID, archived }); if (archived) archivedAt.set(sessionID, 123); else archivedAt.delete(sessionID); sessionInfo[sessionID] = { ...(sessionInfo[sessionID] ?? { id: sessionID }), time: { archived: archivedAt.get(sessionID) ?? null } } },
      instructions: { entry: { async put({ key, value }: any) { entries.set(key, value) }, async remove({ key }: any) { entries.delete(key) } } },
    },
    tool: { async transform(cb: any) { cb({ add(tool: any) { tools[tool.name] = tool } }); return { dispose() {} } } },
    experimental: { automation: { async list() { return opts.automations ?? [] } } },
  }
  const cleanup = await plugin.setup(ctx)
  const run = (name: string, input: any, sessionID = "ses_test_123456", agent = opts.agent ?? "build") =>
    tools[name].execute(input, { sessionID, agent, messageID: "msg_x", id: "call_x", signal: new AbortController().signal })
  return { hooks, tools, lines, entries, updates, sessionInfo, run, cleanup, dir }
}

describe("plugin wiring", () => {
  test("defines plugin, registers context hook and three tools, logs active", async () => {
    const f = await load()
    expect(plugin.id).toBe("opencode.session-handoff")
    expect(typeof f.hooks.context).toBe("function")
    expect(Object.keys(f.tools).sort()).toEqual(["session_handoff_status", "session_handoff_write", "session_rotate"])
    expect(f.lines[0]).toContain("active")
    await f.cleanup()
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
  test("rotate reports failure when archive is not confirmed", async () => {
    const f = await load({}, { hideArchived: true })
    await f.run("session_handoff_write", { goal: "g", state: "s", next_steps: "n" })
    const res = await f.run("session_rotate", { confirm: true })
    expect(res.content).toContain("archive was not confirmed; handoff kept")
    expect(f.updates).toEqual([{ sessionID: "ses_test_123456", archived: true }])
  })
})
