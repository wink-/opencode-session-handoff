// Session rotation wizard: pure logic and the state machine, with every host call injected so the steps run
// and are tested without a Desktop host. gui/init.js wires this to the real services and renders it.
//
// The wizard rotates a session deterministically, one button per step, in this order:
//   1. Handoff     — post the server's handoff prompt to the old session, poll until a usable handoff that was
//                    written after the click exists (a fresh one on record can be accepted instead);
//   2. Replacement — create the new session (same directory and agent, chosen model, rotation metadata), send
//                    the server's first prompt, poll until the new session has answered;
//   3. Repoint     — move every automation whose target is the old session to the new one, id by id, and read
//                    each back;
//   4. Archive     — mark the old session's metadata, then the server RPC `rotate` (the session_rotate gate).
// No step runs without its button; the archive never runs before the replacement answered and step 3 ran.

"use strict"

const RPC_ID = "opencode.session-handoff"
const STORE = "rotate"
const METADATA_KEY = "opencode.session-handoff"
/** How often the wizard polls while it waits for the agent or the new session. */
const POLL_SECONDS = 2
/** How long the wizard waits for a handoff or for the replacement's first answer before it offers Retry. */
const TIMEOUT_MS = 10 * 60 * 1000
/** A usable handoff written at most this long ago may be accepted as it is. */
const FRESH_HANDOFF_MS = 30 * 60 * 1000
/** Tolerated clock difference between the server's file system and the wizard for "written after the click". */
const CLOCK_SKEW_MS = 2000
/** The old session must report idle for this long, after the ask, before the wizard concludes it gave up: a
 * queued prompt can take a few seconds to start a run. */
const IDLE_MS = 15000

const STEPS = ["handoff", "replacement", "repoint", "archive"]

/** The waits above, as one object so a test can shorten them (the host uses the defaults). */
const tuning = { pollSeconds: POLL_SECONDS, timeoutMs: TIMEOUT_MS, freshMs: FRESH_HANDOFF_MS, skewMs: CLOCK_SKEW_MS, idleMs: IDLE_MS }

// ---- errors and responses -----------------------------------------------------------------------

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Why a server response failed: its own text when it says something, else `HTTP <status>`, else a phrase. */
function failureReason(res) {
  if (!res) return "No answer from OpenCode"
  if (res.error) return String(res.error)
  const json = res.json
  if (json && typeof json === "object") {
    const message = json.message || (json.data && json.data.message) || json.error
    if (message) return typeof message === "string" ? message : JSON.stringify(message)
  }
  if (res.status) return `HTTP ${res.status}`
  return "the server did not answer"
}

/** The payload of an RPC answer: `{output}`, `{data:{output}}` or `{data}` (the hardwire helper). */
function rpcOutput(res) {
  if (!res || !res.json || typeof res.json !== "object") return null
  const json = res.json
  if (json.output && typeof json.output === "object") return json.output
  if (json.data && typeof json.data === "object") {
    if (json.data.output && typeof json.data.output === "object") return json.data.output
    return json.data
  }
  return null
}

// ---- models ---------------------------------------------------------------------------------------

/** `providerID/modelID` or `providerID/modelID#variant`, the key the wizard picks models by. */
function modelKey(model) {
  if (!model || typeof model !== "object") return ""
  const provider = typeof model.providerID === "string" ? model.providerID : ""
  const id = typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : ""
  if (!provider || !id) return ""
  const variant = typeof model.variant === "string" && model.variant ? `#${model.variant}` : ""
  return `${provider}/${id}${variant}`
}

/** The `model` ref of `POST /api/session` for a key, or null when the key is not a model. */
function modelRef(key) {
  const match = /^([^/]+)\/([^/#]+)(?:#(.+))?$/.exec(String(key || ""))
  if (!match) return null
  return match[3] ? { providerID: match[1], id: match[2], variant: match[3] } : { providerID: match[1], id: match[2] }
}

/** The target model typed after `/rotate`, or empty. */
function parseTarget(text) {
  const value = String(text == null ? "" : text).trim()
  if (!value) return ""
  const parts = value.split(/\s+/)
  return parts.length === 1 ? parts[0] : value
}

/** What the overview knows about the chosen target. */
function pickTarget(models, currentKey, requested) {
  const options = []
  const seen = new Set()
  const addOption = (key, label) => {
    if (!key || seen.has(key)) return
    seen.add(key)
    options.push({ value: key, label })
  }
  // The base keys (`providerID/modelID`) the list offers, and a display name per base, so the session's own
  // variant key can be added as an option even though the list does not name variants (2.7.0 does not).
  const bases = new Set()
  const names = new Map()
  for (const model of Array.isArray(models) ? models : []) {
    const key = modelKey(model)
    if (!key) continue
    bases.add(key)
    const name = model.name || key
    if (!names.has(key)) names.set(key, name)
    addOption(key, `${name}${key === currentKey ? " (current)" : ""}`)
    // A list entry that carries a `variants` object offers one option per variant (`providerID/modelID#key`).
    const variants = model && model.variants && typeof model.variants === "object" && !Array.isArray(model.variants) ? model.variants : null
    if (variants) {
      for (const variant of Object.keys(variants)) {
        const variantKey = `${key}#${variant}`
        addOption(variantKey, `${name}#${variant}${variantKey === currentKey ? " (current)" : ""}`)
      }
    }
  }
  // The session runs on a key that may carry a variant the list does not name. Its base being listed is
  // enough: add it so the current choice, variant included, is visible and selectable as "(current)".
  if (currentKey && !seen.has(currentKey)) {
    const hash = currentKey.indexOf("#")
    if (hash > 0 && bases.has(currentKey.slice(0, hash))) {
      const base = currentKey.slice(0, hash)
      addOption(currentKey, `${names.get(base) || base}${currentKey.slice(hash)} (current)`)
    }
  }
  const wanted = requested || currentKey || ""
  // A key with `#variant` is valid when its base model is in the list, or it matches an option exactly.
  const hash = wanted.indexOf("#")
  const known = seen.has(wanted) || (hash > 0 && bases.has(wanted.slice(0, hash)))
  if (wanted && !known) {
    return { options, key: wanted, error: `The requested target model "${wanted}" is not available for this directory.` }
  }
  return { options, key: wanted, error: "" }
}

// ---- sessions and messages ----------------------------------------------------------------------

function requestOptions(session) {
  const options = {}
  if (session && session.serverId) options.server = session.serverId
  if (session && session.directory) options.directory = session.directory
  return options
}

function encodeId(id) {
  return encodeURIComponent(String(id))
}

/** The text of a list of parts (`content` on 2.7.0, `parts` on older shapes): its text parts joined. */
function textOf(parts) {
  return (Array.isArray(parts) ? parts : [])
    .filter((part) => part && typeof part === "object" && (part.type === "text" || part.type === undefined) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

/**
 * The text of the first assistant message that has any, or null.
 *
 * `GET /api/session/{id}/message` on 2.7.0 answers `{cursor, data}` with items told apart by `type`: an
 * assistant item is `{type: "assistant", content: [{type: "text", text}], finish, agent, model, time, id}`, a
 * user item `{type: "user", text, time, id}` and an idle item `{type: "idle", outcome, time, id}`. There is no
 * `info.role` and no `parts`; that older shape is still read as a fallback.
 */
function firstAssistantText(messages) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue
    if (message.type === "assistant") {
      const text = textOf(message.content) || textOf(message.parts)
      if (text) return text
      continue
    }
    if (message.type !== undefined) continue
    const role = message.info && message.info.role
    if (role !== "assistant" && message.role !== "assistant") continue
    const text = textOf(message.parts)
    if (text) return text
  }
  return null
}

/**
 * Why a session's run ended badly, when the server says so: the session's own `outcome`, an idle item's
 * `outcome` (2.7.0: `failed` or `interrupted`), an assistant item's `error` (or an older `parts` error), or
 * the session's last failed request.
 */
function failureOfRun(sessionInfo, messages) {
  const outcome = sessionInfo && sessionInfo.outcome
  if (outcome === "failed" || outcome === "interrupted") return `the session's run ended as ${outcome}`
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue
    if (message.type === "idle" && (message.outcome === "failed" || message.outcome === "interrupted")) {
      return `the session's run ended as ${message.outcome}`
    }
    const error = message.error || (Array.isArray(message.parts) ? (message.parts.find((part) => part && part.type === "error") || {}).error : undefined)
    if (error) {
      const name = typeof error === "object" ? error.name || error.message : String(error)
      if (name) return `the run reported an error: ${name}`
    }
  }
  if (sessionInfo && sessionInfo.lastErrorStatus) return `the last request failed (HTTP ${sessionInfo.lastErrorStatus})`
  return ""
}

// ---- automations ---------------------------------------------------------------------------------

/** What changes for one automation when the old session id gives way to the new one. */
function planAutomationPatches(automations, oldID, newID) {
  const plan = []
  for (const row of Array.isArray(automations) ? automations : []) {
    if (!row || !row.action || typeof row.action !== "object") continue
    const target = row.action.to && typeof row.action.to === "object" ? row.action.to.session : undefined
    const prompt = typeof row.action.prompt === "string" ? row.action.prompt : ""
    const pointsHere = target === oldID || prompt.includes(oldID)
    if (!pointsHere) continue
    const changes = []
    const action = JSON.parse(JSON.stringify(row.action))
    if (target === oldID) {
      action.to.session = newID
      changes.push("target")
    }
    if (prompt.includes(oldID)) {
      action.prompt = prompt.split(oldID).join(newID)
      changes.push("prompt")
    }
    plan.push({ id: String(row.id), name: typeof row.name === "string" ? row.name : "", action, changes, ok: false, error: "" })
  }
  return plan
}

/** Reads one automation back after its PATCH: it must target the new session and quote the old id nowhere. */
function verifyPatched(row, item, oldID) {
  if (!row || !row.action || typeof row.action !== "object") return "the server did not return the automation"
  const target = row.action.to && row.action.to.session
  if (item.changes.includes("target") && target !== item.action.to.session) return `its target is still ${target || "unset"}`
  if (typeof row.action.prompt === "string" && row.action.prompt.includes(oldID)) return "its prompt still quotes the old session id"
  return ""
}

// ---- progress (the session store) --------------------------------------------------------------

/**
 * The progress of one session's rotation, kept in the session store.
 * @typedef {object} Progress
 * @property {number} Progress.version
 * @property {string} Progress.oldID
 * @property {string} Progress.target
 * @property {string} Progress.title
 * @property {number | null} Progress.askedAt
 * @property {number | null} Progress.askedLocalAt
 * @property {{ path: string, modifiedAt: number | null, at: string } | null} Progress.handoff
 * @property {string} Progress.handoffError
 * @property {string} Progress.errorStep
 * @property {{ id: string, title: string, at: string, answered: boolean, prompted: boolean, reply: string, error: string } | null} Progress.replacement
 * @property {{ at: string, items: Array<{ id: string, name: string, changes: string[], ok: boolean, error: string }>, found: number } | null} Progress.repoint
 * @property {{ at: string, text: string } | null} Progress.archive
 * @property {string} Progress.error
 * @property {string} Progress.startedAt
 */

/** @returns {Progress} */
function freshProgress(now, oldID, title) {
  return {
    version: 1,
    oldID: String(oldID),
    target: "",
    title: typeof title === "string" ? title : "",
    askedAt: null,
    askedLocalAt: null,
    handoff: null,
    handoffError: "",
    errorStep: "",
    replacement: null,
    repoint: null,
    archive: null,
    error: "",
    startedAt: new Date(now).toISOString(),
  }
}

/** The stored progress, or a fresh one when the value is of another shape (older version, another session). */
/** @returns {Progress} */
function normalizeProgress(value, now, oldID, title) {
  const fresh = freshProgress(now, oldID, title)
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1 || value.oldID !== String(oldID)) return fresh
  const out = { ...fresh }
  for (const key of ["target", "title", "handoffError", "errorStep", "error", "startedAt"]) {
    if (typeof value[key] === "string") out[key] = value[key]
  }
  if (typeof value.askedAt === "number") out.askedAt = value.askedAt
  if (typeof value.askedLocalAt === "number") out.askedLocalAt = value.askedLocalAt
  if (value.handoff && typeof value.handoff.path === "string") out.handoff = { path: value.handoff.path, modifiedAt: typeof value.handoff.modifiedAt === "number" ? value.handoff.modifiedAt : null, at: typeof value.handoff.at === "string" ? value.handoff.at : "" }
  if (value.replacement && typeof value.replacement.id === "string") {
    out.replacement = { id: value.replacement.id, title: typeof value.replacement.title === "string" ? value.replacement.title : "", at: typeof value.replacement.at === "string" ? value.replacement.at : "", answered: value.replacement.answered === true, prompted: value.replacement.prompted === true, reply: typeof value.replacement.reply === "string" ? value.replacement.reply : "", error: typeof value.replacement.error === "string" ? value.replacement.error : "" }
  }
  if (value.repoint && typeof value.repoint === "object" && Array.isArray(value.repoint.items)) {
    out.repoint = { at: typeof value.repoint.at === "string" ? value.repoint.at : "", items: value.repoint.items.map((item) => ({ id: String(item.id), name: String(item.name || ""), changes: Array.isArray(item.changes) ? item.changes.filter((c) => c === "target" || c === "prompt") : [], ok: item.ok === true, error: String(item.error || "") })), found: typeof value.repoint.found === "number" ? value.repoint.found : value.repoint.items.length }
  }
  if (value.archive && typeof value.archive === "object") out.archive = { at: String(value.archive.at || ""), text: String(value.archive.text || "") }
  return out
}

/** The automations of step 3 that still point at the old session: their PATCH failed or did not verify. */
function failedRepoints(progress) {
  return progress.repoint && Array.isArray(progress.repoint.items) ? progress.repoint.items.filter((item) => !item.ok) : []
}

/** Which steps are done. */
function stepState(progress) {
  const replacementAnswered = !!(progress.replacement && progress.replacement.answered)
  // Step 3 counts as done only when every automation it found was repointed and read back; a failed one
  // would leave a reference pointing at an archived session.
  const repointOk = !!progress.repoint && failedRepoints(progress).length === 0
  return {
    handoff: !!progress.handoff,
    replacement: replacementAnswered,
    repoint: repointOk,
    /** Step 3 ran but some automations still point at the old session. */
    repointBlocked: !!progress.repoint && !repointOk,
    archive: !!progress.archive,
    /** Step 4's button: the replacement answered, every reference was repointed, nothing archived yet. */
    canArchive: replacementAnswered && repointOk && !progress.archive,
  }
}

/** The `metadata` of `POST /api/session` for the replacement session. */
function replacementMetadata(progress, now) {
  return { [METADATA_KEY]: { rotatedFrom: progress.oldID, handoff: progress.handoff.path, at: new Date(now).toISOString() } }
}

/** The metadata the old session carries once it is superseded; the server replaces the whole record, so the
 * existing keys are kept. */
function archivedMetadata(existing, newID) {
  const metadata = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {}
  const previous = metadata[METADATA_KEY] && typeof metadata[METADATA_KEY] === "object" ? metadata[METADATA_KEY] : {}
  return { ...metadata, [METADATA_KEY]: { ...previous, rotatedTo: newID } }
}

function agoText(ms) {
  if (ms == null) return "unknown"
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${Math.round(ms / 3_600_000)}h`
}

// A previous rotation's suffix and whatever was appended after it — manual rotations may name the model,
// e.g. "Support — rotated 2026-12-30 (glm-5.4)" — so a wizard rotation yields one dated suffix.
const ROTATED_SUFFIX = / — rotated \d{4}-\d{2}-\d{2}.*$/

/** The local date (`YYYY-MM-DD`) of `now`, a Date or a millisecond timestamp. */
function localDate(now) {
  const d = now instanceof Date ? now : new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

/**
 * The default title of the successor session: the old title with the rotation's local date, so a second
 * rotation replaces the dated suffix instead of growing a second one. Empty when the old title is empty,
 * so callers can fall back (the user can still type any title).
 */
function successorTitle(oldTitle, now) {
  const base = String(oldTitle || "").replace(ROTATED_SUFFIX, "")
  if (!base.trim()) return ""
  return `${base} — rotated ${localDate(now)}`
}

// ---- the wizard -----------------------------------------------------------------------------------

/**
 * The state machine. `host` injects everything that touches the host:
 *   session        — the routed session: `{ id, serverId, directory, title, agent }`
 *   request(method, path, body) → Promise<ServerResponse>   (Server.RequestAsync, already scoped)
 *   rpc(method, input) → Promise<ServerResponse>            (Server.RpcAsync with RPC_ID, already scoped)
 *   load() / save(progress)                                 (the session store)
 *   now() → milliseconds, wait(seconds) → Promise           (Date.now, task.wait)
 *   onChange()                                              (re-render)
 */
class Wizard {
  constructor(host) {
    this.host = host
    this.session = host.session
    // The stored title is a typed or earlier choice only; the session's own title stays on `session.title`,
    // so the dialog can prefill the dated successor default on first open.
    /** @type {Progress} */
    this.progress = normalizeProgress(host.load(), host.now(), host.session.id, "")
    /** The overview: the server's status, the automations and the models; volatile. @type {any} */
    this.overview = { status: null, automations: [], models: [], loading: false, error: "", rpcAvailable: null, targetError: "", targetOptions: [] }
    this.tuning = { ...tuning, ...(host.tuning || {}) }
    this.busy = ""
    this.confirming = false
    /** Bumped by every action; an answer that arrives after a newer action is discarded. */
    this.attempt = 0
    this.token = 0
  }

  save() {
    this.host.save(this.progress)
    this.host.onChange()
  }

  setBusy(busy) {
    this.busy = busy
    this.host.onChange()
  }

  fail(step, message) {
    this.progress.error = message
    this.progress.errorStep = step
    if (step === "handoff") this.progress.handoffError = message
    this.setBusy("")
    this.save()
  }

  clearError() {
    if (this.progress.error || this.progress.handoffError || this.progress.errorStep) {
      this.progress.error = ""
      this.progress.handoffError = ""
      this.progress.errorStep = ""
      this.save()
    }
  }

  /** Re-runs the step that failed. */
  retry() {
    const step = this.progress.errorStep
    if (step === "handoff") return this.askHandoff()
    if (step === "replacement") return this.createReplacement()
    if (step === "repoint") return this.repoint()
    if (step === "archive") return this.armArchive()
    return Promise.resolve()
  }

  /** After the dialog was closed (or Desktop restarted) while a step waited: keep waiting where it stopped. */
  resume() {
    if (this.busy) return
    if (this.progress.askedAt && !this.progress.handoff && !this.progress.replacement && !this.progress.archive) {
      this.busy = "handoff"
      this.resumeHandoffPoll()
    } else if (this.progress.replacement && !this.progress.replacement.answered && !this.progress.archive) {
      this.busy = "replacement"
      this.resumeReplacementPoll()
    }
  }

  // ---- overview ---------------------------------------------------------------------------------

  /** Loads the server's status (RPC), the automations and the models for the overview. */
  async refresh() {
    const attempt = ++this.attempt
    this.overview.loading = true
    this.overview.error = ""
    this.host.onChange()
    const [status, automations, models] = await Promise.all([
      this.rpc("status", { sessionID: this.session.id }).then((res) => ({ res })).catch((error) => ({ error })),
      this.request("GET", `/api/experimental/automation`).then((res) => ({ res })).catch((error) => ({ error })),
      this.request("GET", `/api/model?location[directory]=${encodeURIComponent(this.session.directory || "")}`).then((res) => ({ res })).catch((error) => ({ error })),
    ])
    if (attempt !== this.attempt) return
    this.overview.loading = false
    this.overview.rpcAvailable = !!status.res && status.res.ok && !!rpcOutput(status.res)
    if (this.overview.rpcAvailable) {
      this.overview.status = rpcOutput(status.res)
    } else {
      this.overview.status = null
      this.overview.error = `The session-handoff plugin did not answer on this server (${status.res ? failureReason(status.res) : messageOf(status.error)}). The wizard needs its RPC; nothing will be archived.`
    }
    this.overview.automations = automations.res && automations.res.ok && automations.res.json && Array.isArray(automations.res.json.data) ? automations.res.json.data : []
    this.overview.models = models.res && models.res.ok && models.res.json && Array.isArray(models.res.json.data) ? models.res.json.data : []
    if (!this.overview.automations.length && automations.res && !automations.res.ok) this.overview.error = this.overview.error || `Could not list automations: ${failureReason(automations.res)}`
    this.applyTarget(this.progress.target || this.requested || "")
    this.save()
  }

  /** Re-evaluates the target: a key from the slash argument, a stored choice, or the current model. */
  applyTarget(requested) {
    this.requested = requested
    /** @type {any} */
    const status = this.overview.status
    const current = status && status.model ? status.model : ""
    const picked = pickTarget(this.overview.models, current, requested || this.progress.target)
    this.overview.targetError = picked.error
    this.overview.targetOptions = picked.options
    // An unknown request is kept as the choice, so the error stays visible and step 2 refuses it.
    if (picked.key !== this.progress.target) {
      this.progress.target = picked.key
      this.save()
    }
  }

  setTarget(key) {
    const value = typeof key === "string" ? key : ""
    this.progress.target = value
    this.overview.targetError = ""
    this.requested = ""
    this.save()
  }

  setTitle(title) {
    this.progress.title = typeof title === "string" ? title : ""
    this.save()
  }

  // ---- transport -------------------------------------------------------------------------------

  request(method, path, body) {
    return this.host.request(method, path, body)
  }

  rpc(method, input) {
    // The server rejects an RPC body without `input` (seen on 2.7.0), so an object always goes along.
    return this.host.rpc(method, input && typeof input === "object" ? input : {})
  }

  // ---- step 1: handoff --------------------------------------------------------------------------

  /** A usable handoff written at most FRESH_HANDOFF_MS ago, when the server reports one. */
  freshHandoff() {
    /** @type {any} */
    const status = this.overview.status
    const handoff = status && status.handoff
    if (!handoff || !handoff.usable || !handoff.path || handoff.modifiedAt == null) return null
    // The server computes the age on its own clock; the host clock is only a fallback.
    const age = typeof handoff.ageMs === "number" ? handoff.ageMs : this.host.now() - handoff.modifiedAt
    return age <= this.tuning.freshMs ? { path: handoff.path, modifiedAt: handoff.modifiedAt, ageMs: age } : null
  }

  /** Asks the agent to write the handoff, then polls the server's status until a usable handoff written after
   * the click exists. Stops with an error when the session stays idle, or after TIMEOUT_MS. */
  async askHandoff() {
    if (this.busy) return
    const attempt = ++this.attempt
    const token = ++this.token
    this.clearError()
    this.setBusy("handoff")
    let prompts
    try {
      const policy = await this.rpc("policy", { target: this.progress.target })
      prompts = policy.ok ? rpcOutput(policy) : null
      if (!prompts || typeof prompts.handoffPrompt !== "string") throw new Error(`the handoff prompt is unavailable (${failureReason(policy)})`)
      const posted = await this.request("POST", `/api/session/${encodeId(this.session.id)}/prompt`, { text: prompts.handoffPrompt, delivery: "queue" })
      if (!posted || !posted.ok) throw new Error(`could not post the handoff prompt: ${failureReason(posted)}`)
    } catch (error) {
      if (attempt !== this.attempt) return
      this.fail("handoff", `Step 1 failed: ${messageOf(error)}`)
      return
    }
    if (attempt !== this.attempt) return
    // The handoff file's modifiedAt is the server's clock, so "written after the click" is judged on that
    // clock: the policy RPC returns the server's `now`. The host clock only measures how long we waited.
    const askedLocalAt = this.host.now()
    const askedAt = typeof prompts.now === "number" && Number.isFinite(prompts.now) ? prompts.now : askedLocalAt
    this.progress.askedAt = askedAt
    this.progress.askedLocalAt = askedLocalAt
    this.progress.handoff = null
    this.progress.handoffError = ""
    this.save()
    await this.pollHandoff(token, askedAt, askedLocalAt)
  }

  async pollHandoff(token, askedAt, askedLocalAt) {
    let idleSince = 0
    while (token === this.token) {
      const res = await this.rpc("status", { sessionID: this.session.id })
      if (token !== this.token) return
      /** @type {any} */
      const status = res && res.ok ? rpcOutput(res) : null
      if (!status) {
        this.fail("handoff", `Step 1 could not read the session status: ${failureReason(res)}`)
        return
      }
      this.overview.status = status
      const handoff = status.handoff
      if (handoff && handoff.usable && handoff.modifiedAt != null && handoff.modifiedAt >= askedAt - this.tuning.skewMs) {
        this.progress.handoff = { path: handoff.path, modifiedAt: handoff.modifiedAt, at: new Date(this.host.now()).toISOString() }
        this.progress.handoffError = ""
        this.setBusy("")
        this.save()
        return
      }
      if (status.idle) {
        if (!idleSince) idleSince = this.host.now()
        if (this.host.now() - idleSince >= this.tuning.idleMs) {
          this.fail("handoff", "The session went idle without writing a handoff. Retry asks the agent again.")
          return
        }
      } else {
        idleSince = 0
      }
      if (this.host.now() - askedLocalAt >= this.tuning.timeoutMs) {
        this.fail("handoff", "No handoff was written in 10 minutes. Retry asks the agent again.")
        return
      }
      this.host.onChange()
      await this.host.wait(this.tuning.pollSeconds)
    }
  }

  /** Resumes polling after the dialog was closed while the wizard waited. */
  resumeHandoffPoll() {
    if (this.busy === "handoff" && this.progress.askedAt && !this.progress.handoff) {
      this.clearError()
      const token = ++this.token
      void this.pollHandoff(token, this.progress.askedAt, typeof this.progress.askedLocalAt === "number" ? this.progress.askedLocalAt : this.host.now())
    }
  }

  /** Accepts the fresh handoff the server already has on record instead of asking the agent again. */
  async useExistingHandoff() {
    if (this.busy) return
    const fresh = this.freshHandoff()
    if (!fresh) {
      this.fail("handoff", "No usable handoff written in the last 30 minutes is on record; ask the agent to write one.")
      return
    }
    ++this.attempt
    ++this.token
    this.clearError()
    this.progress.handoff = { path: fresh.path, modifiedAt: fresh.modifiedAt, at: new Date(this.host.now()).toISOString() }
    this.save()
  }

  // ---- step 2: replacement ----------------------------------------------------------------------

  /** Creates the replacement session, sends its first prompt and polls until it has answered. A stored
   * session id is reused, so a retry never creates a second session. */
  async createReplacement() {
    if (this.busy) return
    const attempt = ++this.attempt
    const token = ++this.token
    this.clearError()
    this.setBusy("replacement")
    try {
      if (!this.progress.handoff) throw new Error("write a handoff first (step 1)")
      if (this.overview.targetError) throw new Error(this.overview.targetError)
      const ref = modelRef(this.progress.target)
      if (!ref) throw new Error("choose a target model first")
      let replacement = this.progress.replacement
      let prompts
      if (!replacement) {
        const typed = (this.host.readTitle() || this.progress.title || "").trim()
        // The fallback default carries the rotation date (see successorTitle); an explicitly typed title wins.
        const title = typed || successorTitle(this.session.title, this.host.now()) || this.session.title || "Rotated session"
        this.progress.title = title
        const created = await this.request("POST", "/api/session", {
          title,
          agent: this.session.agent,
          model: ref,
          location: { directory: this.session.directory },
          metadata: replacementMetadata(this.progress, this.host.now()),
        })
        if (attempt !== this.attempt) return
        const info = created && created.ok && created.json && created.json.data
        if (!info || typeof info.id !== "string") throw new Error(`could not create the session: ${failureReason(created)}`)
        replacement = this.progress.replacement = { id: info.id, title: typeof info.title === "string" ? info.title : title, at: new Date(this.host.now()).toISOString(), answered: false, prompted: false, reply: "", error: "" }
        this.save()
      }
      const policy = await this.rpc("policy", { target: this.progress.target, handoffPath: this.progress.handoff.path, sessionID: this.session.id })
      prompts = policy.ok ? rpcOutput(policy) : null
      if (!prompts || typeof prompts.replacementPrompt !== "string" || !prompts.replacementPrompt || prompts.replacementPrompt.includes("{{")) {
        throw new Error(`the first prompt for the new session is unavailable (${failureReason(policy)})`)
      }
      if (!replacement.prompted) {
        const sent = await this.request("POST", `/api/session/${encodeId(replacement.id)}/prompt`, { text: prompts.replacementPrompt, delivery: "queue" })
        if (attempt !== this.attempt) return
        if (!sent || !sent.ok) throw new Error(`could not send the first prompt to the new session: ${failureReason(sent)}`)
        replacement.prompted = true
        this.save()
      }
    } catch (error) {
      if (attempt !== this.attempt) return
      this.fail("replacement", `Step 2 failed: ${messageOf(error)}`)
      return
    }
    await this.pollReplacement(token)
  }

  async pollReplacement(token) {
    const replacement = this.progress.replacement
    if (!replacement) return
    while (token === this.token) {
      const [sessionRes, messagesRes] = await Promise.all([
        this.request("GET", `/api/session/${encodeId(replacement.id)}`),
        this.request("GET", `/api/session/${encodeId(replacement.id)}/message`),
      ])
      if (token !== this.token) return
      /** @type {any} */
      const info = sessionRes && sessionRes.ok && sessionRes.json ? sessionRes.json.data : null
      const messages = messagesRes && messagesRes.ok && messagesRes.json && Array.isArray(messagesRes.json.data) ? messagesRes.json.data : null
      if (!info || !messages) {
        this.fail("replacement", `Step 2 could not read the new session: ${failureReason(sessionRes.ok ? messagesRes : sessionRes)}`)
        return
      }
      const reply = firstAssistantText(messages)
      if (reply) {
        replacement.answered = true
        replacement.reply = reply
        replacement.error = ""
        this.setBusy("")
        this.save()
        return
      }
      const why = failureOfRun(info, messages)
      if (why) {
        replacement.error = why
        this.fail("replacement", `The new session stopped before it answered: ${why}. Retry waits again; its first prompt is not re-sent.`)
        return
      }
      if (this.host.now() - Date.parse(replacement.at) >= this.tuning.timeoutMs) {
        this.fail("replacement", "The new session has not answered in 10 minutes. Retry waits again.")
        return
      }
      this.host.onChange()
      await this.host.wait(this.tuning.pollSeconds)
    }
  }

  resumeReplacementPoll() {
    if (this.busy === "replacement" && this.progress.replacement && !this.progress.replacement.answered) {
      this.clearError()
      const token = ++this.token
      void this.pollReplacement(token)
    }
  }

  // ---- step 3: repoint -----------------------------------------------------------------------------

  /** Moves every automation that targets the old session to the new one and reads each back. */
  async repoint() {
    if (this.busy) return
    const attempt = ++this.attempt
    this.clearError()
    this.setBusy("repoint")
    let rows
    try {
      const listed = await this.request("GET", "/api/experimental/automation")
      if (attempt !== this.attempt) return
      rows = listed && listed.ok && listed.json && Array.isArray(listed.json.data) ? listed.json.data : null
      if (!rows) throw new Error(`could not list automations: ${failureReason(listed)}`)
    } catch (error) {
      if (attempt !== this.attempt) return
      this.fail("repoint", `Step 3 failed: ${messageOf(error)}`)
      return
    }
    const oldID = this.session.id
    const newID = this.progress.replacement ? this.progress.replacement.id : ""
    const plan = newID ? planAutomationPatches(rows, oldID, newID) : []
    this.overview.automations = rows
    // A retry keeps the earlier results: the automations that were repointed no longer appear in a fresh
    // plan, but their verified status stays in the list.
    const items = new Map()
    for (const previous of this.progress.repoint ? this.progress.repoint.items : []) items.set(previous.id, previous)
    const record = () => {
      this.progress.repoint = { at: new Date(this.host.now()).toISOString(), items: [...items.values()], found: items.size }
      this.save()
    }
    for (const item of plan) {
      if (attempt !== this.attempt) return
      let ok = false
      let error = ""
      try {
        const patched = await this.request("PATCH", `/api/experimental/automation/${encodeId(item.id)}`, { action: item.action })
        /** @type {any} */
        const after = patched && patched.ok && patched.json && patched.json.data ? patched.json.data : null
        if (!after) {
          error = `PATCH failed: ${failureReason(patched)}`
        } else {
          const read = await this.request("GET", `/api/experimental/automation/${encodeId(item.id)}`)
          /** @type {any} */
          const row = read && read.ok && read.json && read.json.data ? read.json.data : after
          error = verifyPatched(row, item, oldID)
          ok = !error
          if (!ok) error = `not verified: ${error}`
        }
      } catch (error_) {
        error = `PATCH failed: ${messageOf(error_)}`
      }
      items.set(item.id, { id: item.id, name: item.name, changes: item.changes, ok, error })
      record()
    }
    this.setBusy("")
    const failed = failedRepoints(this.progress)
    if (failed.length) {
      // Not an error of the step's own request, but the archive stays blocked until these are repointed.
      this.progress.error = `Step 3: ${failed.length} automation(s) still point at this session: ${failed.map((item) => `${item.id}${item.name ? ` (${item.name})` : ""} (${item.error || "not verified"})`).join(", ")}. Retry step 3 before archiving.`
      this.progress.errorStep = "repoint"
    } else {
      this.progress.error = ""
      this.progress.errorStep = ""
    }
    this.save()
  }

  // ---- step 4: archive ---------------------------------------------------------------------------

  /** Enables the Confirm button; a second click runs the archive. */
  armArchive() {
    if (!stepState(this.progress).canArchive || this.busy) return
    this.confirming = true
    this.clearError()
    this.host.onChange()
  }

  disarmArchive() {
    this.confirming = false
    this.host.onChange()
  }

  /** Marks the old session's metadata, then archives through the server RPC (the session_rotate gate). The
   * archive never runs through a bare PATCH: no RPC, no archive. */
  async archive() {
    if (!this.confirming || this.busy) return
    const attempt = ++this.attempt
    this.confirming = false
    this.clearError()
    this.setBusy("archive")
    const newID = this.progress.replacement ? this.progress.replacement.id : ""
    try {
      if (!stepState(this.progress).canArchive || !newID) throw new Error("the archive is not ready: the replacement must have answered and every automation must have been repointed (step 3)")
      const current = await this.request("GET", `/api/session/${encodeId(this.session.id)}`)
      if (attempt !== this.attempt) return
      /** @type {any} */
      const info = current && current.ok && current.json ? current.json.data : null
      if (!info) throw new Error(`could not read the old session: ${failureReason(current)}`)
      const marked = await this.request("PATCH", `/api/session/${encodeId(this.session.id)}`, { metadata: archivedMetadata(info.metadata, newID) })
      if (attempt !== this.attempt) return
      if (!marked || !marked.ok) throw new Error(`could not mark the old session (metadata rotatedTo): ${failureReason(marked)}; nothing was archived`)
      const rotated = await this.rpc("rotate", { sessionID: this.session.id, confirm: true, handoffPath: this.progress.handoff ? this.progress.handoff.path : "" })
      if (attempt !== this.attempt) return
      const output = rotated && rotated.ok ? rpcOutput(rotated) : null
      if (!output || typeof output.content !== "string") {
        throw new Error(`the archive RPC did not answer (${failureReason(rotated)}); the session was not archived`)
      }
      // The server's gate refused (stale, empty, foreign or missing handoff): its text is the reason.
      if (output.ok !== true || output.archived !== true) {
        throw new Error(`the server refused to archive: ${output.content}`)
      }
      this.progress.archive = { at: new Date(this.host.now()).toISOString(), text: output.content }
      this.setBusy("")
      this.save()
    } catch (error) {
      if (attempt !== this.attempt) return
      this.fail("archive", `Step 4 failed: ${messageOf(error)}`)
    }
  }

  // ---- reset -------------------------------------------------------------------------------------

  /** Forgets the progress of this session (the dialog's "Start over"); nothing on the server is touched. */
  reset() {
    ++this.attempt
    ++this.token
    const target = this.progress.target
    this.progress = freshProgress(this.host.now(), this.session.id, "")
    this.progress.target = target
    this.confirming = false
    this.busy = ""
    this.overview.error = ""
    this.save()
  }

  dispose() {
    ++this.attempt
    ++this.token
  }
}

module.exports = {
  RPC_ID,
  STORE,
  METADATA_KEY,
  POLL_SECONDS,
  TIMEOUT_MS,
  FRESH_HANDOFF_MS,
  CLOCK_SKEW_MS,
  IDLE_MS,
  STEPS,
  tuning,
  Wizard,
  messageOf,
  failureReason,
  rpcOutput,
  modelKey,
  modelRef,
  parseTarget,
  pickTarget,
  requestOptions,
  firstAssistantText,
  failureOfRun,
  planAutomationPatches,
  verifyPatched,
  failedRepoints,
  freshProgress,
  normalizeProgress,
  stepState,
  replacementMetadata,
  archivedMetadata,
  agoText,
  successorTitle,
}
