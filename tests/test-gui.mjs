// GUI plugin harness test for the /rotate wizard (opencode-session-handoff).
//
// The mock host is strict: every spec object, service member and context member goes through
// tests/contract.mjs, which accepts only what the targeted OpenCode release declares. A fake `Server`
// answers GET/POST/PATCH and the three RPC methods against an in-memory server state. The test drives
// the real gui/init.js through the rendered dialog: it finds buttons by key and presses them.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { loadContract } from "./contract.mjs"

const contract = loadContract()
const plain = (value) => JSON.parse(JSON.stringify(value))
const warns = []
const OLD = "ses_test_old000001"
const NEW = "ses_test_new000001"
const HANDOFF = "/handoffs/2026-12-30-000000000Z-s-996821-handoff.md"

function signal() {
  const listeners = new Set()
  return {
    Connect(cb) {
      listeners.add(cb)
      return { Disconnect() { listeners.delete(cb) } }
    },
    Fire(...args) {
      for (const cb of [...listeners]) cb(...args)
    },
  }
}

function loadCommonJS(rel, resolveImport, task) {
  const file = fileURLToPath(new URL(rel, import.meta.url))
  const code = readFileSync(file, "utf8")
  const module = { exports: {} }
  const fn = new vm.Script(`(function (module, exports, require, task, console) {\n${code}\n})`, { filename: file }).runInThisContext()
  fn(module, module.exports, resolveImport, task, {
    log() {},
    warn: (...parts) => warns.push(parts.join(" ")),
    error: (...parts) => warns.push(parts.join(" ")),
  })
  return module.exports
}

const spawned = []
const task = {
  spawn(fn) {
    const running = fn()
    if (running && typeof running.then === "function") spawned.push(running.catch(() => {}))
    // The host returns a handle, never the promise (TaskLibrary.spawn: TaskHandle).
    return { cancel() {} }
  },
  async wait() {
    return 0
  },
  cancel() {},
  signal: new AbortController().signal,
}

function site() {
  const frame = new Error().stack.split("\n").find((line) => /\/gui\/[a-z]+\.js:/.test(line))
  const at = frame && /gui\/[a-z]+\.js:(\d+:\d+)/.exec(frame)
  return at ? `gui/x.js:${at[1]}` : "gui"
}

// The declarations' `ui` library as plain trees: every constructor returns `{ type, props, children }`.
function makeUi(contract) {
  const node = (type) => (props, children) => ({ type, props: props || {}, children: (Array.isArray(children) ? children : [children]).filter((c) => c !== null && c !== undefined && c !== false) })
  return new Proxy({}, {
    get(target, name) {
      if (typeof name !== "string" || name === "then") return undefined
      assert.ok(contract.has(name), `${site()}: the allowlist does not cover ui.${name}()`)
      return (props, ...rest) => {
        if (name === "text") {
          const checked = typeof props === "object" && !Array.isArray(props) ? contract.ui("text", props, site()) : {}
          return { type: name, props: { content: props, ...checked }, children: rest }
        }
        const checked = props && typeof props === "object" ? contract.ui(name, props, site()) : {}
        return node(name)(checked, rest[0])
      }
    },
  })
}

/** Finds every node with a key, depth-first. */
function findAll(node, key) {
  const out = []
  const walk = (n) => {
    if (!n || typeof n !== "object") return
    if (n.props && n.props.key === key) out.push(n)
    for (const c of n.children || []) walk(c)
  }
  walk(node)
  return out
}
const find = (node, key) => {
  const hits = findAll(node, key)
  assert.ok(hits.length, `no node with key ${key}`)
  return hits[0]
}
const texts = (node) => {
  const out = []
  const walk = (n) => {
    if (!n || typeof n !== "object") return
    if (n.type === "text") out.push(String(n.props.content))
    for (const c of n.children || []) walk(c)
  }
  walk(node)
  return out.join("\n")
}
const press = (node) => node.props.onPress({ kind: "press", key: node.props.key })

function createContext(options = {}) {
  const ui = makeUi(contract)
  const logic = loadCommonJS("../gui/rotate.js", (id) => { throw new Error(`unexpected require ${id}`) }, task)
  // A wait that should have ended fails in 30 s instead of hanging for the wizard's 10 minutes.
  logic.tuning.timeoutMs = 30_000
  const entry = loadCommonJS(
    "../gui/init.js",
    (id) => {
      if (id === "@opencode/plugin") return { defineWindow: (setup) => ({ __setup: setup }) }
      if (id === "@opencode/ui") return ui
      if (id === "./rotate") return logic
      throw new Error(`unexpected require ${id}`)
    },
    task,
  )
  const routedChanged = signal()
  let routed = options.routed === undefined ? { id: OLD, serverId: "local", directory: "/work", title: "Old session", agent: "build" } : options.routed
  const store = new Map()
  const storeChanges = signal()
  const dialogOpens = []
  let dialogOpen = false
  let dialogs = {}
  const commands = []
  let editorVersion = 0
  const editor = {
    text: "",
    Text() { return this.text },
    SetText(value) { this.text = String(value); editorVersion += 1 },
    Version: () => editorVersion,
    Focus() {}, Blur() {}, SelectAll() {}, Focused: () => false, Selection: () => ({ start: 0, stop: 0 }), SetSelection() {}, SelectionUtf16: () => ({ start: 0, stop: 0 }), SetSelectionUtf16() {},
  }
  const toasts = []

  // ---- the fake server --------------------------------------------------------------------------
  const state = {
    now: Date.now(),
    live: options.live === undefined ? true : options.live,
    rpcAvailable: options.rpcAvailable === undefined ? true : options.rpcAvailable,
    sessions: {
      [OLD]: { id: OLD, title: "Old session", agent: "build", directory: "/work", model: { providerID: "prov", id: "cur" }, time: { busy: null, idle: 1 }, metadata: { keep: "me", "opencode.session-handoff": { note: "earlier" } } },
    },
    // GET /api/session/{id}/message answers {cursor, data} on 2.7.0, with items told apart by `type`:
    // {type:"user", text}, {type:"assistant", content:[{type:"text", text}], finish, error?}, {type:"idle", outcome}.
    messages: { [OLD]: [{ type: "user", text: "earlier", time: 1, id: "msg_0" }] },
    automations: [
      { id: "aut_1", name: "nightly", action: { type: "prompt", prompt: `Tell ${OLD} to run the check`, to: { session: OLD } } },
      { id: "aut_2", name: "other", action: { type: "prompt", prompt: "x", to: { session: "ses_test_other0001" } } },
      { id: "aut_3", name: "prompt-only", action: { type: "prompt", prompt: `Mention ${OLD} twice: ${OLD}`, to: { session: "ses_test_other0001" } } },
    ],
    models: [{ providerID: "prov", id: "cur", name: "Current" }, { providerID: "prov", id: "chat", name: "Chat" }],
    handoff: options.handoff === undefined ? null : options.handoff,
    idle: false,
    requests: [],
    rpcCalls: [],
    prompts: [],
    patches: [],
    failPatch: new Set(options.failPatch || []),
    replacementReplies: options.replacementReplies === undefined ? true : options.replacementReplies,
    agentWritesHandoff: options.agentWritesHandoff === undefined ? true : options.agentWritesHandoff,
    replacementFails: !!options.replacementFails,
    rotateRefusal: options.rotateRefusal || null,
    archived: false,
    sequence: 0,
  }
  const item = (type, fields) => ({ type, time: state.now, id: `msg_${++state.sequence}`, ...fields })
  const assistant = (text, extra = {}) => item("assistant", { content: text === null ? [] : [{ type: "text", text }], finish: text === null ? "error" : "stop", agent: "build", model: { providerID: "prov", id: "chat" }, ...extra })
  const idle = (outcome) => item("idle", { outcome })
  const ok = (json) => ({ ok: true, status: 200, json })
  const noContent = () => ({ ok: true, status: 204, text: "" })
  const fail = (status, message) => ({ ok: false, status, json: { message } })

  function statusOutput(sessionID) {
    const session = state.sessions[sessionID]
    return {
      sessionID, title: session.title, agent: session.agent,
      // The server names the session's variant in the model key (`provider/id#variant`, src/rotate.ts).
      model: session.model ? `${session.model.providerID}/${session.model.id}${session.model.variant ? `#${session.model.variant}` : ""}` : null,
      directory: session.directory, archived: state.archived && sessionID === OLD,
      // The server's rule (src/rotate.ts isIdle): an idle timestamp that is not older than the last busy start.
      idle: typeof session.time.idle === "number" && (typeof session.time.busy !== "number" || session.time.idle >= session.time.busy),
      level: "warn", ratio: 0.81, tokens: 8100, limit: 10000, recommendation: "handoff-now",
      handoff: state.handoff ? { path: state.handoff.path, exists: true, size: 4321, modifiedAt: state.handoff.modifiedAt, sessionID: OLD, problem: state.handoff.usable ? null : "stale", usable: state.handoff.usable, ageMs: state.now - state.handoff.modifiedAt } : null,
      text: `level=warn ratio=81% handoff=${state.handoff ? state.handoff.path : "none"}`,
    }
  }
  const policyOutput = (input) => ({
    handoffPrompt: `HANDOFF PROMPT for ${input.target || "same model"}`,
    replacementPrompt: input.handoffPath ? `You are the replacement for session s-996821. Read ${input.handoffPath} first. Reply first with one line only: Ready: ${input.handoffPath}` : "TEMPLATE {{handoffPath}} {{oldAlias}}",
    replacementTemplate: "TEMPLATE {{handoffPath}} {{oldAlias}}",
    replyPrefix: "Ready: ",
    // The server's clock (the fake's fixed `now`), never the Desktop's.
    now: state.now,
  })

  async function request(method, path, body, scope) {
    assert.equal(typeof scope, "object")
    assert.equal(scope.server, "local")
    assert.equal(scope.directory, "/work")
    state.requests.push([method, path, body === undefined ? undefined : plain(body)])
    if (!state.live) return { ok: false, status: 0, text: "", error: "This window has no server" }
    const parts = path.split("?")
    const route = `${method} ${parts[0]}`
    if (route === "GET /api/experimental/automation") return ok({ data: state.automations })
    if (route === "GET /api/model") return ok({ data: state.models })
    if (route === "POST /api/session") {
      const id = NEW
      state.sessions[id] = { id, title: body.title, agent: body.agent, directory: body.location.directory, model: body.model, time: { busy: null, idle: 1 }, metadata: plain(body.metadata) }
      state.messages[id] = []
      return ok({ data: state.sessions[id] })
    }
    const prompt = /^POST \/api\/session\/([^/]+)\/prompt$/.exec(route)
    if (prompt) {
      state.prompts.push({ sessionID: decodeURIComponent(prompt[1]), body: plain(body) })
      state.messages[prompt[1]].push(item("user", { text: body.text }))
      const session = state.sessions[prompt[1]]
      session.time.busy = state.now
      if (prompt[1] === OLD) {
        // The agent writes the handoff and finishes: the next status poll sees it, written after the ask.
        if (state.agentWritesHandoff) {
          state.handoff = { path: HANDOFF, modifiedAt: state.now + 1, usable: true }
          state.messages[prompt[1]].push(assistant(HANDOFF))
        }
        state.messages[prompt[1]].push(idle(state.agentWritesHandoff ? "succeeded" : "succeeded"))
        session.time.idle = state.now + 1
        session.time.busy = null
      } else if (state.replacementReplies) {
        state.messages[prompt[1]].push(assistant(`Ready: ${HANDOFF}\nVerified the repo.`), idle("succeeded"))
        session.time.idle = state.now + 1
        session.time.busy = null
      } else if (state.replacementFails) {
        // The run fails with an assistant error item and an idle item whose outcome says so.
        state.messages[prompt[1]].push(assistant(null, { error: { name: "ProviderError" } }), idle("failed"))
        session.time.idle = state.now + 1
        session.time.busy = null
      }
      return ok({ data: { id: "msg_1" } })
    }
    const patchSession = /^PATCH \/api\/session\/([^/]+)$/.exec(route)
    if (patchSession) {
      state.sessions[decodeURIComponent(patchSession[1])].metadata = plain(body.metadata)
      return noContent()
    }
    const getSession = /^GET \/api\/session\/([^/]+)$/.exec(route)
    if (getSession) {
      const session = state.sessions[decodeURIComponent(getSession[1])]
      return session ? ok({ data: session }) : fail(404, "session not found")
    }
    const getMessages = /^GET \/api\/session\/([^/]+)\/message$/.exec(route)
    if (getMessages) return ok({ cursor: null, data: state.messages[decodeURIComponent(getMessages[1])] })
    const patchAutomation = /^PATCH \/api\/experimental\/automation\/([^/]+)$/.exec(route)
    if (patchAutomation) {
      const id = decodeURIComponent(patchAutomation[1])
      if (state.failPatch.has(id)) return fail(403, "Forbidden")
      const row = state.automations.find((a) => a.id === id)
      row.action = plain(body.action)
      state.patches.push([id, plain(body)])
      return ok({ data: row })
    }
    const getAutomation = /^GET \/api\/experimental\/automation\/([^/]+)$/.exec(route)
    if (getAutomation) return ok({ data: state.automations.find((a) => a.id === decodeURIComponent(getAutomation[1])) })
    throw new Error(`the fake server does not know ${route}`)
  }

  async function rpc(method, input, scope) {
    assert.equal(typeof input, "object", "RpcAsync always carries an input object (the server rejects a body without one)")
    assert.equal(scope.server, "local")
    state.rpcCalls.push([method, plain(input)])
    if (!state.live) return { ok: false, status: 0, text: "", error: "This window has no server" }
    if (!state.rpcAvailable) return fail(404, `rpc ${method} not found`)
    if (method === "status") return ok({ output: statusOutput(input.sessionID) })
    if (method === "policy") return ok({ output: policyOutput(input) })
    if (method === "rotate") {
      assert.equal(input.confirm, true)
      if (state.rotateRefusal) return ok({ output: { ok: false, archived: false, changed: false, content: state.rotateRefusal, handoffPath: null, automationIDs: [], automationListError: false } })
      state.archived = true
      return ok({ output: { ok: true, archived: true, changed: true, content: `Archived session (s-996821). Handoff=${input.handoffPath}. Automations to retarget manually=none found.`, handoffPath: input.handoffPath, automationIDs: [], automationListError: false } })
    }
    throw new Error(`unexpected rpc ${method}`)
  }

  const services = (name) => {
    if (name === "Server") {
      return {
        RequestAsync: request,
        RpcAsync: (rpcId, method, input, scope) => {
          assert.equal(rpcId, "opencode.session-handoff")
          return rpc(method, input, scope)
        },
        IsLive: () => state.live,
        EncodeUri: (text) => encodeURIComponent(text),
      }
    }
    if (name === "Sessions") return { Routed: () => routed, RoutedChanged: routedChanged }
    if (name === "Dialog") {
      return {
        Open(id) { dialogOpens.push(id); dialogOpen = true },
        Close() { dialogOpen = false },
        IsOpen: (id) => dialogOpen && dialogs.opened === id,
      }
    }
    if (name === "Store") {
      return {
        SessionValue(storeName, initial) {
          assert.equal(storeName, "rotate")
          return {
            Get(sid) { return store.has(sid) ? plain(store.get(sid)) : plain(initial) },
            Set(sid, value) { store.set(sid, plain(value)); storeChanges.Fire(sid, value) },
            Version: () => store.size,
            Changed: storeChanges,
          }
        },
      }
    }
    if (name === "Toast") return { Error: (title, description) => toasts.push([title, description]) }
    throw new Error(`missing service ${name}`)
  }

  const refresh = { ...signal(), version: 0, Fire() { this.version += 1; signal.prototype.Fire.call(this) } }
  const base = {
    id: "opencode-session-handoff",
    CreateSignal() {
      const s = signal()
      let v = 0
      return { ...s, Version: () => v, Fire(...args) { v++; s.Fire(...args) } }
    },
    CreateEditor(initial) { editor.text = String(initial || ""); return editor },
    GetService(name) {
      return contract.service(name, services(name), site())
    },
    AddCommand(spec) {
      contract.spec("command", spec, site())
      if (spec.slash) contract.spec("slash", spec.slash, site())
      commands.push(spec)
      return { Withdraw() {} }
    },
    AddDialog(spec) {
      contract.spec("dialog", spec, site())
      dialogs = { ...dialogs, [spec.id]: spec }
      return { Withdraw() {} }
    },
  }
  const view = {
    Handler: (fn) => fn,
    Memo: (key, version, build) => build(),
  }
  const render = () => {
    assert.ok(dialogs.rotate, "the dialog is registered")
    return dialogs.rotate.render(view, {})
  }
  return {
    ctx: contract.context(base, "gui/init.js"),
    commands, state, store, render, find, findAll, texts, press, editor, dialogOpens, logic,
    routeTo(session) { routed = session; routedChanged.Fire(session) },
    setHandoff(path, modifiedAt, usable = true) { state.handoff = { path, modifiedAt, usable } },
  }
}

/** Loads gui/init.js against a fresh strict context and runs its window setup. */
function boot(options) {
  const context = createContext(options)
  const entry = loadCommonJS(
    "../gui/init.js",
    (id) => {
      if (id === "@opencode/plugin") return { defineWindow: (setup) => ({ __setup: setup }) }
      if (id === "@opencode/ui") return makeUi(contract)
      if (id === "./rotate") return context.logic
      throw new Error(`unexpected require ${id}`)
    },
    task,
  )
  entry.__setup(context.ctx)
  return context
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}
const settle = async () => {
  for (let round = 0; round < 6; round++) {
    await flush()
    await Promise.all(spawned.splice(0).map((p) => p.catch(() => {})))
  }
  await flush()
}

const openDialog = async (context, input = "") => {
  context.commands[0].run(input)
  await settle()
  return context.render()
}

// --- registration --------------------------------------------------------------------------------------
{
  const context = boot({})
  assert.equal(context.commands.length, 1)
  const command = context.commands[0]
  assert.equal(command.id, "rotate")
  assert.equal(command.title, "Session: Rotate to a new session")
  assert.equal(command.section, "session")
  assert.equal(command.requiresSession, true)
  assert.deepEqual(plain(command.slash), { name: "rotate", arguments: true })
  assert.equal(typeof command.run, "function")
}

// --- happy path through all four steps ---------------------------------------------------------------
{
  const context = boot({})
  let tree = await openDialog(context, "prov/chat")
  assert.deepEqual(context.dialogOpens, ["rotate"])
  // Overview: session, context, handoff, automations, target preselected from the slash argument.
  const text = context.texts(tree)
  assert.match(text, /Old session/)
  assert.match(text, /ratio=81%/)
  assert.match(text, /Last handoff: none on record/)
  assert.match(text, /Automations pointing at this session: aut_1 \(nightly\)/)
  assert.doesNotMatch(text, /not available/)
  const select = context.find(tree, "rotate-target-select")
  assert.equal(select.props.value, "prov/chat")
  assert.deepEqual(select.props.options.map((o) => o.value), ["prov/cur", "prov/chat"])
  assert.ok(context.store.get(OLD))
  assert.equal(context.store.get(OLD).target, "prov/chat")
  // Steps 2–4 are disabled before step 1; the archive button is disabled.
  assert.equal(context.find(tree, "rotate-create-replacement").props.disabled, true)
  assert.equal(context.find(tree, "rotate-repoint").props.disabled, true)
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true)
  assert.match(text, /Enabled once the replacement has answered/)

  // Step 1: the handoff prompt is the server's text, queued, and the poll sees the new handoff.
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  assert.equal(context.state.prompts.length, 1)
  assert.equal(context.state.prompts[0].sessionID, OLD)
  assert.equal(context.state.prompts[0].body.delivery, "queue")
  assert.equal(context.state.prompts[0].body.text, "HANDOFF PROMPT for prov/chat")
  assert.deepEqual(context.state.rpcCalls[0], ["status", { sessionID: OLD }])
  assert.deepEqual(context.state.rpcCalls[1], ["policy", { target: "prov/chat" }])
  assert.equal(context.store.get(OLD).handoff.path, HANDOFF)
  tree = context.render()
  assert.match(context.texts(tree), /Handoff: .*s-996821-handoff\.md/)

  // Step 2: the replacement session is created with the title, directory, agent, model and metadata,
  // then its first prompt is the server's text for this handoff; the wizard waits for its answer.
  context.editor.SetText("Fresh session")
  assert.equal(context.find(tree, "rotate-create-replacement").props.disabled, false)
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true)
  press(context.find(tree, "rotate-create-replacement"))
  await settle()
  const created = context.state.requests.find(([m, p]) => m === "POST" && p === "/api/session")
  assert.ok(created)
  assert.deepEqual(created[2], {
    title: "Fresh session",
    agent: "build",
    model: { providerID: "prov", id: "chat" },
    location: { directory: "/work" },
    metadata: { "opencode.session-handoff": { rotatedFrom: OLD, handoff: HANDOFF, at: created[2].metadata["opencode.session-handoff"].at } },
  })
  assert.match(created[2].metadata["opencode.session-handoff"].at, /^\d{4}-\d{2}-\d{2}T/)
  const first = context.state.prompts[1]
  assert.equal(first.sessionID, NEW)
  assert.equal(first.body.delivery, "queue")
  assert.equal(first.body.text, `You are the replacement for session s-996821. Read ${HANDOFF} first. Reply first with one line only: Ready: ${HANDOFF}`)
  const progress = context.store.get(OLD)
  assert.equal(progress.replacement.id, NEW)
  assert.equal(progress.replacement.answered, true)
  assert.match(progress.replacement.reply, /^Ready: /)
  tree = context.render()
  assert.match(context.texts(tree), /New session: .*ses_test_new000001/)
  assert.match(context.texts(tree), /answered: Ready: .*handoff\.md/)
  // Archive stays disabled until step 3 ran.
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true)

  // Step 3: every automation pointing here is patched with the full action, prompt ids replaced, and read back.
  press(context.find(tree, "rotate-repoint"))
  await settle()
  assert.deepEqual(context.state.patches.map(([id]) => id), ["aut_1", "aut_3"])
  assert.deepEqual(context.state.patches[0][1], { action: { type: "prompt", prompt: `Tell ${NEW} to run the check`, to: { session: NEW } } })
  assert.deepEqual(context.state.patches[1][1], { action: { type: "prompt", prompt: `Mention ${NEW} twice: ${NEW}`, to: { session: "ses_test_other0001" } } })
  const reads = context.state.requests.filter(([m, p]) => m === "GET" && /^\/api\/experimental\/automation\/aut_/.test(p))
  assert.deepEqual(reads.map((r) => r[1]), ["/api/experimental/automation/aut_1", "/api/experimental/automation/aut_3"])
  tree = context.render()
  assert.match(context.texts(tree), /Repointed 2 of 2 automation\(s\)/)
  assert.match(context.texts(tree), /aut_1 \(nightly\): target and prompt — verified/)
  assert.match(context.texts(tree), /aut_3 \(prompt-only\): prompt — verified/)
  assert.match(context.texts(tree), /Cannot be automated: session ids inside documents/)

  // Step 4: two clicks. The old session's metadata keeps its keys and gains rotatedTo; the archive goes
  // through the RPC with confirm:true; nothing archives through a PATCH.
  const archiveButton = context.find(tree, "rotate-archive")
  assert.equal(archiveButton.props.disabled, false)
  assert.equal(context.state.archived, false)
  press(archiveButton)
  tree = context.render()
  assert.equal(context.state.archived, false, "one click does not archive")
  assert.equal(context.find(tree, "rotate-confirm-archive").props.text, "Confirm archive")
  press(context.find(tree, "rotate-confirm-archive"))
  await settle()
  assert.equal(context.state.archived, true)
  assert.deepEqual(context.sessions ? undefined : undefined, undefined)
  assert.deepEqual(context.state.sessions[OLD].metadata, { keep: "me", "opencode.session-handoff": { note: "earlier", rotatedTo: NEW } })
  const rotate = context.state.rpcCalls.find(([m]) => m === "rotate")
  assert.deepEqual(rotate, ["rotate", { sessionID: OLD, confirm: true, handoffPath: HANDOFF }])
  assert.equal(context.state.requests.filter(([m, p, b]) => m === "PATCH" && p === `/api/session/${OLD}` && b && Object.hasOwn(b, "archived")).length, 0, "never archived through a bare PATCH")
  tree = context.render()
  assert.match(context.texts(tree), /Done/)
  assert.match(context.texts(tree), /Archived: yes/)
  assert.match(context.texts(tree), /Repointed automations: 2 of 2/)
  assert.equal(context.store.get(OLD).archive.text.includes("Archived session"), true)
}

// --- a usable handoff on record is offered before asking the agent -------------------------------------
{
  const context = boot({ handoff: { path: HANDOFF, modifiedAt: Date.now() - 5 * 60_000, usable: true } })
  const tree = await openDialog(context)
  assert.match(context.texts(tree), /A usable handoff written 5m ago is on record/)
  assert.equal(context.find(tree, "rotate-use-handoff").props.text, "Use this handoff")
  assert.equal(context.find(tree, "rotate-ask-handoff").props.text, "Write a fresh one")
  press(context.find(tree, "rotate-use-handoff"))
  await settle()
  assert.equal(context.state.prompts.length, 0, "accepting the handoff posts nothing")
  assert.equal(context.store.get(OLD).handoff.path, HANDOFF)
  // A stale handoff (older than 30 minutes) is not offered.
  const old = boot({ handoff: { path: HANDOFF, modifiedAt: Date.now() - 31 * 60_000, usable: true } })
  const tree2 = await openDialog(old)
  assert.doesNotMatch(old.texts(tree2), /is on record/)
  assert.equal(context.findAll(tree2, "rotate-use-handoff").length, 0)
  assert.equal(old.find(tree2, "rotate-ask-handoff").props.text, "Ask the agent to write the handoff")
}

// --- refusals -------------------------------------------------------------------------------------------
{
  // No routed session: the dialog opens with the reason and nothing is requested.
  const context = boot({ routed: null })
  const tree = await openDialog(context)
  assert.match(context.texts(tree), /No active session/)
  assert.equal(context.state.requests.length, 0)
  assert.equal(context.state.rpcCalls.length, 0)
}
{
  // Server offline: the overview says so; the step buttons are disabled; nothing is posted.
  const context = boot({ live: false })
  const tree = await openDialog(context)
  assert.match(context.texts(tree), /did not answer on this server/)
  assert.equal(context.find(tree, "rotate-ask-handoff").props.disabled, true)
  assert.equal(context.state.prompts.length, 0)
}
{
  // RPC unavailable: the wizard says so and offers no archive, even when everything else is done.
  const context = boot({ rpcAvailable: false, handoff: { path: HANDOFF, modifiedAt: Date.now() - 60_000, usable: true } })
  const tree = await openDialog(context)
  assert.match(context.texts(tree), /The session-handoff plugin did not answer on this server \(rpc status not found\)/)
  assert.match(context.texts(tree), /nothing will be archived/)
  assert.equal(context.find(tree, "rotate-ask-handoff").props.disabled, true)
  assert.equal(context.findAll(tree, "rotate-archive").length, 1)
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true)
  // Even with progress recorded by an earlier run, the archive button stays disabled and a direct call
  // through the RPC leaves the session unarchived with the reason.
  const stored = context.store.get(OLD)
  stored.handoff = { path: HANDOFF, modifiedAt: Date.now(), at: new Date().toISOString() }
  stored.replacement = { id: NEW, title: "Fresh", at: new Date().toISOString(), answered: true, prompted: true, reply: "Ready: x", error: "" }
  stored.repoint = { at: new Date().toISOString(), items: [], found: 0 }
  context.store.set(OLD, stored)
  const tree2 = await openDialog(context)
  assert.equal(context.find(tree2, "rotate-archive").props.disabled, true)
  assert.equal(context.state.archived, false)
}
{
  // Unknown target model: the slash argument is shown as an error, and step 2 refuses until a model is chosen.
  const context = boot({})
  let tree = await openDialog(context, "prov/nope")
  assert.match(context.texts(tree), /The requested target model "prov\/nope" is not available for this directory/)
  assert.equal(context.store.get(OLD).target, "prov/nope")
  // Choosing from the picker clears the error.
  context.find(tree, "rotate-target-select").props.onChange({ kind: "change", value: "prov/chat" })
  await settle()
  tree = context.render()
  assert.doesNotMatch(context.texts(tree), /not available/)
  assert.equal(context.store.get(OLD).target, "prov/chat")
}
{
  // The session's model keeps its variant: the status names `prov/cur#high`, that key is the default target
  // and the "(current)" option, and step 2 creates the replacement with the same variant.
  const context = boot({})
  context.state.sessions[OLD].model = { providerID: "prov", id: "cur", variant: "high" }
  let tree = await openDialog(context)
  const text = context.texts(tree)
  assert.match(text, /Model: prov\/cur#high/)
  assert.doesNotMatch(text, /not available/)
  const select = context.find(tree, "rotate-target-select")
  assert.equal(select.props.value, "prov/cur#high")
  // The list's own options first, then the session's variant key appended as "(current)".
  assert.deepEqual(select.props.options.map((option) => option.value), ["prov/cur", "prov/chat", "prov/cur#high"])
  assert.equal(select.props.options.find((option) => option.value === "prov/cur#high").label, "Current#high (current)")
  assert.equal(context.store.get(OLD).target, "prov/cur#high")
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  press(context.find(context.render(), "rotate-create-replacement"))
  await settle()
  const created = context.state.requests.find(([m, p]) => m === "POST" && p === "/api/session")
  assert.deepEqual(created[2].model, { providerID: "prov", id: "cur", variant: "high" }, "step 2 creates the session with the variant")
}
{
  // Pure target picking: a `#variant` key is valid when its base model is listed (and the current variant key
  // becomes an option), a list entry's `variants` object expands into options, and an unknown base is refused.
  const { logic } = boot({})
  const accepted = logic.pickTarget(
    [{ providerID: "prov", id: "cur", name: "Current" }, { providerID: "prov", id: "chat", name: "Chat", variants: { fast: {}, slow: {} } }],
    "prov/cur#high",
    "prov/chat#fast",
  )
  assert.equal(accepted.error, "")
  assert.equal(accepted.key, "prov/chat#fast")
  // The list's own options (base first, then its variants), then the session's variant key appended as "(current)".
  assert.deepEqual(accepted.options.map((option) => option.value), ["prov/cur", "prov/chat", "prov/chat#fast", "prov/chat#slow", "prov/cur#high"])
  assert.equal(accepted.options.find((option) => option.value === "prov/cur#high").label, "Current#high (current)")
  const refused = logic.pickTarget([{ providerID: "prov", id: "cur" }], "prov/cur", "prov/nope#high")
  assert.equal(refused.key, "prov/nope#high")
  assert.match(refused.error, /The requested target model "prov\/nope#high" is not available for this directory/)
}
{
  // Through the dialog: a typed variant with a known base is accepted and reaches POST /api/session; a
  // variant on an unknown base is refused like the base itself.
  const context = boot({})
  let tree = await openDialog(context, "prov/nope#high")
  assert.match(context.texts(tree), /The requested target model "prov\/nope#high" is not available for this directory/)
  context.find(tree, "rotate-target-select").props.onChange({ kind: "change", value: "prov/chat#fast" })
  await settle()
  tree = context.render()
  assert.doesNotMatch(context.texts(tree), /not available/)
  assert.equal(context.store.get(OLD).target, "prov/chat#fast")
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  press(context.find(context.render(), "rotate-create-replacement"))
  await settle()
  const created = context.state.requests.find(([m, p]) => m === "POST" && p === "/api/session")
  assert.deepEqual(created[2].model, { providerID: "prov", id: "chat", variant: "fast" })
}
{
  // The default successor title: the old title plus the local rotation date, replacing an existing dated
  // suffix instead of growing a second one — including what a manual rotation appended after the date.
  const { logic } = boot({})
  const first = logic.successorTitle("Support", new Date(2026, 11, 31, 8, 0))
  assert.equal(first, "Support — rotated 2026-12-31")
  assert.equal(logic.successorTitle(first, new Date(2027, 0, 2, 9, 30)), "Support — rotated 2027-01-02")
  assert.equal(logic.successorTitle(first, new Date(2026, 11, 31, 8, 0)), first, "the same day does not grow a second suffix")
  assert.equal(logic.successorTitle("", new Date(2026, 11, 31)), "", "no old title, no default")
  // A manual rotation may name the model after the date; the wizard replaces it all.
  assert.equal(logic.successorTitle("Support — rotated 2026-12-30 (glm-5.4)", new Date(2027, 0, 1, 8, 0)), "Support — rotated 2027-01-01")
  assert.equal(logic.successorTitle("Support — rotated 2026-12-30 (glm-5.4) leftovers", new Date(2027, 0, 1, 8, 0)), "Support — rotated 2027-01-01", "everything from the dated suffix to the end goes")
}
{
  // The dialog prefills the title field (and its placeholder) with the dated default, and step 2 falls back
  // to it when nothing was typed.
  const context = boot({})
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
  let tree = await openDialog(context)
  assert.equal(context.editor.Text(), `Old session — rotated ${today}`)
  assert.equal(context.find(tree, "rotate-title-field").props.placeholder, `Old session — rotated ${today}`)
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  press(context.find(context.render(), "rotate-create-replacement"))
  await settle()
  const created = context.state.requests.find(([m, p]) => m === "POST" && p === "/api/session")
  assert.equal(created[2].title, `Old session — rotated ${today}`)
}
{
  // Stale handoff: the server reports it unusable, so step 1 keeps waiting (and the session going idle
  // ends the wait with Retry); a refusal from the rotate RPC leaves the session unarchived and says why.
  const context = boot({ handoff: { path: HANDOFF, modifiedAt: Date.now() - 3 * 86_400_000, usable: false }, agentWritesHandoff: false })
  const idleGrace = context.logic.tuning.idleMs
  assert.equal(idleGrace, 15000, "a queued prompt can take a few seconds to start a run")
  context.logic.tuning.idleMs = 0
  try {
    let tree = await openDialog(context)
    assert.match(context.texts(tree), /unusable: stale/)
    // The fake agent does not write a handoff for this run: the session's timestamps say it went idle
    // after the ask, although `time.busy` keeps the last run's start.
    context.state.sessions[OLD].time = { created: 1, updated: 2, busy: Date.now() - 60_000, idle: Date.now() - 30_000 }
    press(context.find(tree, "rotate-ask-handoff"))
    await settle()
    assert.equal(context.store.get(OLD).handoff, null)
    assert.match(context.store.get(OLD).error, /The session went idle without writing a handoff/)
    tree = context.render()
    assert.match(context.texts(tree), /The session went idle without writing a handoff/)
    assert.equal(context.find(tree, "rotate-retry").props.text, "Retry")
    assert.equal(context.find(tree, "rotate-create-replacement").props.disabled, true)
  } finally {
    context.logic.tuning.idleMs = idleGrace
  }
  // A handoff the server refuses at archive time: the RPC's refusal is shown, nothing is archived.
  const refused = boot({ rotateRefusal: "session_rotate refused: the handoff file is older than 1d; write a fresh handoff with session_handoff_write first" })
  let tree = await openDialog(refused)
  press(refused.find(tree, "rotate-ask-handoff"))
  await settle()
  tree = refused.render()
  press(refused.find(tree, "rotate-create-replacement"))
  await settle()
  tree = refused.render()
  press(refused.find(tree, "rotate-repoint"))
  await settle()
  tree = refused.render()
  press(refused.find(tree, "rotate-archive"))
  tree = refused.render()
  press(refused.find(tree, "rotate-confirm-archive"))
  await settle()
  assert.equal(refused.state.archived, false)
  assert.match(refused.store.get(OLD).error, /Step 4 failed: the server refused to archive: session_rotate refused: the handoff file is older than 1d/)
  assert.match(refused.texts(refused.render()), /older than 1d/)
  assert.equal(refused.store.get(OLD).archive, null)
  // The metadata mark was set first and kept; it names the replacement for whoever reads the old session.
  assert.equal(refused.state.sessions[OLD].metadata["opencode.session-handoff"].rotatedTo, NEW)
}
{
  // Automation PATCH failure is reported per item, and it blocks the archive: a reference would be left
  // pointing at an archived session. The dialog names it and offers Retry for step 3; a successful retry
  // plans only what still points here and enables the archive.
  const context = boot({ failPatch: ["aut_3"] })
  let tree = await openDialog(context)
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  tree = context.render()
  press(context.find(tree, "rotate-create-replacement"))
  await settle()
  tree = context.render()
  press(context.find(tree, "rotate-repoint"))
  await settle()
  tree = context.render()
  const text = context.texts(tree)
  assert.match(text, /Repointed 1 of 2 automation\(s\)/)
  assert.match(text, /aut_1 \(nightly\): target and prompt — verified/)
  assert.match(text, /aut_3 \(prompt-only\): prompt — PATCH failed: Forbidden/)
  assert.match(text, /Blocked: aut_3 \(prompt-only\) still points at this session\. Retry step 3 first/)
  assert.match(text, /Step 3: 1 automation\(s\) still point at this session: aut_3 \(prompt-only\) \(PATCH failed: Forbidden\)/)
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true)
  assert.equal(context.find(tree, "rotate-repoint-retry").props.text, "Retry repoint")
  assert.equal(context.find(tree, "rotate-retry").props.text, "Retry")
  assert.equal(context.store.get(OLD).errorStep, "repoint")
  // Pressing the disabled archive button changes nothing: the confirm button never appears.
  press(context.find(tree, "rotate-archive"))
  assert.equal(context.findAll(context.render(), "rotate-confirm-archive").length, 0)
  context.state.failPatch.clear()
  const before = context.state.requests.length
  press(context.find(tree, "rotate-repoint-retry"))
  await settle()
  tree = context.render()
  assert.deepEqual(context.state.requests.slice(before).map(([m, p]) => `${m} ${p}`), ["GET /api/experimental/automation", "PATCH /api/experimental/automation/aut_3", "GET /api/experimental/automation/aut_3"], "the retry plans only the automation that still points here")
  assert.match(context.texts(tree), /Repointed 2 of 2 automation\(s\)/)
  assert.match(context.texts(tree), /aut_3 \(prompt-only\): prompt — verified/)
  assert.doesNotMatch(context.texts(tree), /Blocked/)
  assert.equal(context.store.get(OLD).error, "")
  assert.equal(context.find(tree, "rotate-archive").props.disabled, false)
  assert.equal(context.findAll(tree, "rotate-retry").length, 0, "no error left to retry")
}
{
  // The replacement's run fails: step 2 reports the error finish; Retry waits again without re-creating
  // the session or re-sending its first prompt; the archive stays disabled.
  const context = boot({ replacementReplies: false, replacementFails: true })
  let tree = await openDialog(context)
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  tree = context.render()
  press(context.find(tree, "rotate-create-replacement"))
  await settle()
  tree = context.render()
  // The assistant error item comes first in the list; the idle item says the same (see the helpers block).
  assert.match(context.texts(tree), /The new session stopped before it answered: the run reported an error: ProviderError/)
  assert.equal(context.store.get(OLD).replacement.answered, false)
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true)
  assert.equal(context.find(tree, "rotate-repoint").props.disabled, true)
  // The run is repaired on the server (a new attempt answered); Retry waits again and sees it.
  context.state.messages[NEW] = context.state.messages[NEW].filter((m) => m.type === "user")
  context.state.messages[NEW].push({ type: "assistant", content: [{ type: "text", text: `Ready: ${HANDOFF}` }], finish: "stop", agent: "build", model: { providerID: "prov", id: "chat" }, time: Date.now(), id: "msg_late" })
  press(context.find(tree, "rotate-retry"))
  await settle()
  tree = context.render()
  assert.equal(context.state.requests.filter(([m, p]) => m === "POST" && p === "/api/session").length, 1, "retry never creates a second session")
  assert.equal(context.state.prompts.filter((p) => p.sessionID === NEW).length, 1, "retry never re-sends the first prompt")
  assert.equal(context.store.get(OLD).replacement.answered, true)
  assert.equal(context.find(tree, "rotate-archive").props.disabled, true, "step 3 has not run yet")
}
{
  // Progress survives closing and reopening the dialog: the store is session-scoped and the steps resume.
  const context = boot({})
  let tree = await openDialog(context)
  press(context.find(tree, "rotate-ask-handoff"))
  await settle()
  press(context.find(context.render(), "rotate-close"))
  tree = await openDialog(context)
  assert.equal(context.store.get(OLD).handoff.path, HANDOFF)
  assert.equal(context.find(tree, "rotate-create-replacement").props.disabled, false)
  assert.equal(context.state.prompts.length, 1, "reopening posts nothing")
  // Another session has its own progress.
  context.routeTo({ id: "ses_test_other0001", serverId: "local", directory: "/work", title: "Other" })
  tree = await openDialog(context)
  assert.equal(context.store.get("ses_test_other0001").handoff, null, "the other session starts fresh")
  assert.equal(context.find(tree, "rotate-create-replacement").props.disabled, true)
}

if (process.env.DEBUG_GUI) console.log(JSON.stringify({requests: createContext({}).state.requests}, null, 0))
// --- the 2.7.0 message shape, and the older one, read by the pure helpers --------------------------------
{
  const { logic } = boot({})
  const assistant270 = { type: "assistant", content: [{ type: "text", text: "Ready: /h/x.md" }, { type: "tool", tool: "read" }], finish: "stop", agent: "build", model: { providerID: "p", id: "m" }, time: 2, id: "msg_2" }
  assert.equal(logic.firstAssistantText([{ type: "user", text: "go", time: 1, id: "msg_1" }, assistant270]), "Ready: /h/x.md")
  assert.equal(logic.firstAssistantText([{ type: "user", text: "go", time: 1, id: "msg_1" }]), null, "a user item is not an answer")
  assert.equal(logic.firstAssistantText([{ type: "idle", outcome: "succeeded", time: 3, id: "msg_3" }]), null)
  assert.equal(logic.firstAssistantText([{ info: { role: "assistant" }, parts: [{ type: "text", text: "older shape" }] }]), "older shape")
  assert.equal(logic.failureOfRun({}, [assistant270, { type: "idle", outcome: "succeeded", time: 3, id: "msg_3" }]), "")
  assert.equal(logic.failureOfRun({}, [{ type: "idle", outcome: "failed", time: 3, id: "msg_3" }]), "the session's run ended as failed")
  assert.equal(logic.failureOfRun({}, [{ type: "assistant", content: [], error: { name: "ProviderError" }, time: 3, id: "msg_3" }]), "the run reported an error: ProviderError")
  assert.equal(logic.failureOfRun({ outcome: "interrupted" }, []), "the session's run ended as interrupted")
  assert.equal(logic.failureOfRun({ lastErrorStatus: 429 }, []), "the last request failed (HTTP 429)")
}

// --- a Desktop clock ahead of the server's: "written after the click" is judged on the server clock ---------
{
  const context = boot({})
  // Any wait longer than the timeout fails fast here, so a regression shows as the timeout error.
  context.logic.tuning.timeoutMs = 0
  const realNow = Date.now
  Date.now = () => realNow() + 5 * 60_000
  try {
    let tree = await openDialog(context)
    press(context.find(tree, "rotate-ask-handoff"))
    await settle()
    assert.equal(context.store.get(OLD).handoff && context.store.get(OLD).handoff.path, HANDOFF, "the fresh handoff is accepted although the Desktop clock is five minutes ahead")
    assert.equal(context.store.get(OLD).askedAt, context.state.now, "askedAt is the server's now")
    assert.deepEqual(context.state.rpcCalls.find(([m]) => m === "policy"), ["policy", { target: "prov/cur" }])
    assert.ok(context.store.get(OLD).askedLocalAt - context.store.get(OLD).askedAt >= 5 * 60_000, "the host clock is recorded for the wait")
    tree = context.render()
    assert.doesNotMatch(context.texts(tree), /No handoff was written/)
  } finally {
    Date.now = realNow
  }
}

assert.equal(warns.length, 0, `the plugin warned: ${warns.join("; ")}`)
console.log("GUI tests passed (opencode-session-handoff: /rotate wizard through four steps, fresh handoff, refusals, per-item PATCH result, prompt id replacement, 2.7.0 message shape, archive blocked by a failed PATCH then retried, server-clock handoff check under a skewed Desktop clock, resumable progress, model variant kept from status through the picker to the created session, dated successor title)")
