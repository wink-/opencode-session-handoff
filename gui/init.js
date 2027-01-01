// Session handoff: a `/rotate [target model]` slash command and modal dialog that rotates the routed session
// step by step. The agent writes only the handoff text; the dialog does the mechanical steps itself in a fixed
// order (handoff, replacement, repoint, archive), each behind its own button, with progress kept in a
// session-scoped store so the dialog can be closed and reopened mid-way.
//
// This file is wiring and rendering only: the state machine, patch planning and result formatting live in
// ./rotate.js and are tested without a host. Every server call goes through `Server.RequestAsync`
// (capability `server-write`) or `Server.RpcAsync` to the server plugin's RPC (`opencode.session-handoff`).
//
// CommonJS, because OpenCode's Rune GUI plugin host loads gui/*.js as Psychoscript/CommonJS.

"use strict"

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const logic = require("./rotate")

const DIALOG = "rotate"
const TITLE = "Rotate session"

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Store = ctx.GetService("Store")

  const refresh = ctx.CreateSignal()
  const progress = Store.SessionValue(logic.STORE, logic.freshProgress(Date.now(), "", ""))
  const titleEditor = ctx.CreateEditor("")

  /** The wizard of the session the dialog was opened for; one at a time. */
  /** @type {any} */
  let wizard = null

  function routed() {
    try {
      return Sessions.Routed() || null
    } catch (error) {
      return null
    }
  }

  function scope(session) {
    return logic.requestOptions(session)
  }

  function hostFor(session) {
    return {
      session,
      request: (method, path, body) => Server.RequestAsync(method, path, body, scope(session)),
      rpc: (method, input) => Server.RpcAsync(logic.RPC_ID, method, input, scope(session)),
      load: () => progress.Get(session.id),
      save: (value) => progress.Set(session.id, value),
      now: () => Date.now(),
      wait: (seconds) => task.wait(seconds),
      readTitle: () => titleEditor.Text(),
      onChange: () => refresh.Fire(),
    }
  }

  /** @returns {any} */
  function wizardFor(session) {
    if (!wizard || wizard.session.id !== session.id) {
      if (wizard) wizard.dispose()
      wizard = new logic.Wizard(hostFor(session))
    }
    return wizard
  }

  function open(input) {
    Dialog.Open(DIALOG)
    const session = routed()
    if (!session || typeof session.id !== "string" || !session.id) return
    const w = wizardFor(session)
    w.requested = logic.parseTarget(input)
    // The default successor title carries the rotation date; a stored (typed) title wins over it.
    if (!titleEditor.Text()) titleEditor.SetText(w.progress.title || logic.successorTitle(session.title, Date.now()) || session.title || "")
    task.spawn(async () => {
      await w.refresh()
      w.resume()
    })
  }

  function close() {
    Dialog.Close()
  }

  /** A step button: the typed title is kept before the step runs. */
  function step(w, run) {
    w.setTitle(titleEditor.Text())
    task.spawn(() => run())
  }

  function label(text, props) {
    return ui.text(text, { size: 12, color: "text-weak", selectable: true, wrap: true, ...props })
  }

  function overviewRows(w) {
    const view = w.overview
    const status = view.status
    const session = w.session
    const rows = []
    const title = (status && status.title) || session.title || session.id
    rows.push(
      ui.row({ key: "rotate-overview-title", w: "full", gap: 8, align: "center" }, [
        ui.text(title, { key: "rotate-title", size: 14, weight: "semibold", selectable: true, wrap: true }),
        status && status.archived ? ui.badge({ key: "rotate-archived-badge", text: "archived", variant: "warning" }) : null,
      ]),
    )
    rows.push(
      label(`Agent: ${status && status.agent ? status.agent : session.agent || "unknown"} · Model: ${status && status.model ? status.model : session.modelId ? `${session.providerId || ""}/${session.modelId}` : "unknown"} · Directory: ${status && status.directory ? status.directory : session.directory || "unknown"}`, {
        key: "rotate-overview-meta",
        selectable: true,
      }),
    )
    if (status) {
      const ratio = status.ratio === null || status.ratio === undefined ? "unknown" : `${Math.round(status.ratio * 100)}%`
      rows.push(
        label(`Context: level=${status.level} ratio=${ratio} tokens=${status.tokens == null ? "unknown" : status.tokens} / limit=${status.limit == null ? "unknown" : status.limit} · recommendation=${status.recommendation}`, {
          key: "rotate-overview-context",
          color: status.level === "critical" ? "status-danger" : status.level === "warn" ? "status-warning" : "text-weak",
        }),
      )
      const handoff = status.handoff
      if (handoff) {
        const age = handoff.ageMs == null ? "unknown age" : `written ${logic.agoText(handoff.ageMs)} ago`
        const usable = handoff.usable ? "usable for rotation" : `unusable: ${handoff.problem || (handoff.sessionID && handoff.sessionID !== status.sessionID ? "belongs to another session" : "not usable")}`
        rows.push(label(`Last handoff: ${handoff.path} (${handoff.exists ? age : "missing"}, ${usable})`, { key: "rotate-overview-handoff" }))
      } else {
        rows.push(label("Last handoff: none on record", { key: "rotate-overview-handoff" }))
      }
    }
    const pointing = (view.automations || []).filter((row) => row && row.action && row.action.to && row.action.to.session === session.id)
    rows.push(
      label(
        pointing.length
          ? `Automations pointing at this session: ${pointing.map((row) => `${row.id}${row.name ? ` (${row.name})` : ""}`).join(", ")}`
          : view.automations.length
            ? "Automations pointing at this session: none"
            : "Automations: not listed yet",
        { key: "rotate-overview-automations" },
      ),
    )
    if (view.loading) rows.push(ui.loader({ key: "rotate-overview-loading" }))
    const options = view.targetOptions && view.targetOptions.length ? view.targetOptions : [{ value: w.progress.target, label: w.progress.target || "current model" }]
    rows.push(
      ui.col({ key: "rotate-target", w: "full", gap: 4 }, [
        label("Target model", { key: "rotate-target-label" }),
        ui.select({
          key: "rotate-target-select",
          value: view.targetError ? "" : w.progress.target,
          options,
          placeholder: view.targetError ? w.progress.target : "Choose a model",
          disabled: !!w.progress.replacement,
          onChange: (event) => w.setTarget(event.value),
        }),
        view.targetError ? ui.text(view.targetError, { key: "rotate-target-error", size: 12, color: "status-danger", selectable: true, wrap: true }) : null,
      ]),
    )
    rows.push(
      ui.col({ key: "rotate-new-title", w: "full", gap: 4 }, [
        label("New session title", { key: "rotate-new-title-label" }),
        ui.field({ key: "rotate-title-field", editor: titleEditor, placeholder: logic.successorTitle(session.title, Date.now()) || session.title || "Rotated session", disabled: !!w.progress.replacement }),
      ]),
    )
    return rows
  }

  function stepRow(w, key, title, detail, buttons, done) {
    return ui.row({ key, w: "full", gap: 10, align: "center", px: 8, py: 6 }, [
      ui.badge({ key: `${key}-badge`, text: done ? "done" : w.busy === key ? "running" : "todo", variant: done ? "success" : w.busy === key ? "accent" : "neutral" }),
      ui.col({ key: `${key}-text`, grow: 1, gap: 2 }, [ui.text(title, { key: `${key}-title`, size: 13, weight: "medium", selectable: true }), ...(detail ? [detail] : [])]),
      ui.row({ key: `${key}-buttons`, gap: 6 }, buttons),
    ])
  }

  function body(view) {
    const session = wizard ? wizard.session : routed()
    const w = wizard
    const handler = (fn) => view.Handler(() => fn())
    const footer = ui.row({ key: "rotate-footer", w: "full", gap: 8, px: 16, py: 12, align: "center" }, [
      ...(w && w.progress.error
        ? [
            ui.button({ key: "rotate-retry", text: "Retry", variant: "primary", size: "small", disabled: !!w.busy, onPress: handler(() => step(w, () => w.retry())) }),
            ui.button({ key: "rotate-start-over", text: "Start over", variant: "ghost", size: "small", disabled: !!w.busy, onPress: handler(() => w.reset()) }),
          ]
        : []),
      ui.button({ key: "rotate-close", text: "Close", variant: "outline", size: "small", onPress: handler(() => close()) }),
    ])
    if (!session || typeof session.id !== "string" || !session.id) {
      return ui.frame({ key: "rotate-root", w: "full", h: "full", direction: "col", gap: 0 }, [
        ui.dialogHeader({ key: "rotate-header", title: TITLE, description: "Hand off this session to a fresh one, step by step" }),
        ui.col({ key: "rotate-body", w: "full", grow: 1, gap: 6, px: 16, py: 8 }, [
          ui.text("No active session. Open a session and run /rotate again.", { key: "rotate-no-session", size: 12, color: "status-danger", selectable: true, wrap: true }),
        ]),
        ui.divider({ key: "rotate-divider" }),
        footer,
      ])
    }
    const current = wizardFor(session)
    const steps = stepStateOf(current)
    const content = []
    if (current.overview.error) {
      content.push(ui.text(current.overview.error, { key: "rotate-overview-error", size: 12, color: "status-danger", selectable: true, wrap: true }))
    }
    content.push(ui.col({ key: "rotate-overview", w: "full", gap: 4, px: 8, py: 6 }, overviewRows(current)))
    content.push(ui.divider({ key: "rotate-steps-divider" }))
    const rpcReady = current.overview.rpcAvailable !== false
    const fresh = current.freshHandoff()

    // Step 1 — handoff.
    const handoffDetail = current.progress.handoff
      ? label(`Handoff: ${current.progress.handoff.path}`, { key: "rotate-handoff-detail" })
      : fresh
        ? label(`A usable handoff written ${logic.agoText(fresh.ageMs)} ago is on record: ${fresh.path}`, { key: "rotate-handoff-detail" })
        : label("Posts the handoff prompt to this session and waits for the agent to write the handoff file.", { key: "rotate-handoff-detail" })
    content.push(
      stepRow(
        current,
        "rotate-step-handoff",
        "1. Handoff",
        handoffDetail,
        current.progress.handoff
          ? []
          : [
              ...(fresh ? [ui.button({ key: "rotate-use-handoff", text: "Use this handoff", variant: "outline", size: "small", disabled: !!current.busy || !rpcReady, onPress: handler(() => step(current, () => current.useExistingHandoff())) })] : []),
              ui.button({
                key: "rotate-ask-handoff",
                text: current.busy === "handoff" ? "Waiting for the handoff…" : fresh ? "Write a fresh one" : "Ask the agent to write the handoff",
                variant: "primary",
                size: "small",
                loading: current.busy === "handoff",
                disabled: (!!current.busy && current.busy !== "handoff") || !rpcReady,
                onPress: handler(() => step(current, () => current.askHandoff())),
              }),
            ],
        steps.handoff,
      ),
    )

    // Step 2 — replacement.
    const replacement = current.progress.replacement
    content.push(
      stepRow(
        current,
        "rotate-step-replacement",
        "2. Replacement",
        replacement
          ? label(`New session: ${replacement.title || "untitled"} (${replacement.id})${replacement.answered ? ` — answered: ${firstLine(replacement.reply)}` : current.busy === "replacement" ? " — waiting for the new session to answer…" : ""}`, { key: "rotate-replacement-detail" })
          : label("Creates the replacement session (same directory and agent, chosen model), sends its first prompt and waits for its answer.", { key: "rotate-replacement-detail" }),
        replacement && replacement.answered
          ? []
          : [
              ui.button({
                key: "rotate-create-replacement",
                text: replacement ? "Wait for the new session" : "Create replacement session",
                variant: "primary",
                size: "small",
                loading: current.busy === "replacement",
                disabled: !!current.busy || !steps.handoff || !rpcReady,
                onPress: handler(() => step(current, () => current.createReplacement())),
              }),
            ],
        steps.replacement,
      ),
    )

    // Step 3 — repoint.
    const repoint = current.progress.repoint
    content.push(
      stepRow(
        current,
        "rotate-step-repoint",
        "3. Repoint references",
        repoint
          ? ui.col({ key: "rotate-repoint-detail", gap: 2 }, [
              label(repoint.found ? `Repointed ${repoint.items.filter((item) => item.ok).length} of ${repoint.found} automation(s).` : "No automation pointed at this session; nothing to repoint.", { key: "rotate-repoint-summary" }),
              ...repoint.items.map((item) =>
                label(`${item.id}${item.name ? ` (${item.name})` : ""}: ${item.changes.join(" and ") || "nothing"}${item.ok ? " — verified" : ` — ${item.error || "not verified"}`}`, {
                  key: `rotate-repoint-item-${item.id}`,
                  color: item.ok ? "text-weak" : "status-danger",
                }),
              ),
              label("Cannot be automated: session ids inside documents, notes and other sessions' instructions, and plugin option allowlists in the OpenCode config (for example a coordinator allowlist in another plugin's options). Update those by hand.", { key: "rotate-repoint-reminder", selectable: true }),
            ])
          : label("Moves every automation whose target is this session to the new session, and reads each one back.", { key: "rotate-repoint-detail" }),
        steps.repoint
          ? []
          : [
              ui.button({
                key: repoint ? "rotate-repoint-retry" : "rotate-repoint",
                // A retry plans only what still points here; the earlier results stay listed.
                text: repoint ? "Retry repoint" : "Repoint references",
                variant: "primary",
                size: "small",
                loading: current.busy === "repoint",
                disabled: !!current.busy || !steps.replacement || !rpcReady,
                onPress: handler(() => step(current, () => current.repoint())),
              }),
            ],
        steps.repoint,
      ),
    )

    // Step 4 — archive: two clicks, only after the replacement answered and step 3 ran.
    const archive = current.progress.archive
    content.push(
      stepRow(
        current,
        "rotate-step-archive",
        "4. Archive",
        archive
          ? label(archive.text, { key: "rotate-archive-detail" })
          : !steps.replacement
            ? label("Enabled once the replacement has answered.", { key: "rotate-archive-detail" })
            : steps.repointBlocked
              ? label(`Blocked: ${logic.failedRepoints(current.progress).map((item) => `${item.id}${item.name ? ` (${item.name})` : ""}`).join(", ")} still point${logic.failedRepoints(current.progress).length === 1 ? "s" : ""} at this session. Retry step 3 first; archiving now would leave them targeting an archived session.`, { key: "rotate-archive-detail", color: "status-danger" })
            : !steps.repoint
              ? label("Enabled once step 3 has run.", { key: "rotate-archive-detail" })
              : label("Marks this session as rotated, then archives it through the server's rotation gate (handoff checked again there).", { key: "rotate-archive-detail" }),
        archive
          ? []
          : current.confirming
            ? [
                ui.button({ key: "rotate-confirm-archive", text: "Confirm archive", variant: "danger", size: "small", loading: current.busy === "archive", disabled: !!current.busy, onPress: handler(() => step(current, () => current.archive())) }),
                ui.button({ key: "rotate-cancel-archive", text: "Cancel", variant: "outline", size: "small", disabled: !!current.busy, onPress: handler(() => current.disarmArchive()) }),
              ]
            : [
                ui.button({
                  key: "rotate-archive",
                  text: "Archive old session",
                  variant: "outline",
                  size: "small",
                  disabled: !steps.canArchive || !!current.busy || !rpcReady,
                  onPress: handler(() => current.armArchive()),
                }),
              ],
        steps.archive,
      ),
    )
    if (steps.archive && replacement) {
      content.push(
        ui.col({ key: "rotate-done", w: "full", gap: 3, px: 8, py: 6 }, [
          ui.text("Done", { key: "rotate-done-title", size: 13, weight: "semibold", selectable: true }),
          label(`New session: ${replacement.title || "untitled"} (${replacement.id})`, { key: "rotate-done-new" }),
          label(`Handoff: ${current.progress.handoff ? current.progress.handoff.path : "unknown"}`, { key: "rotate-done-handoff" }),
          label(`Repointed automations: ${repoint ? `${repoint.items.filter((item) => item.ok).length} of ${repoint.found}` : "unknown"}`, { key: "rotate-done-repoint" }),
          label("Archived: yes", { key: "rotate-done-archive" }),
        ]),
      )
    }
    return ui.frame({ key: "rotate-root", w: "full", h: "full", direction: "col", gap: 0 }, [
      ui.dialogHeader({ key: "rotate-header", title: TITLE, description: "Hand off this session to a fresh one, step by step" }),
      ui.col({ key: "rotate-body", w: "full", grow: 1, gap: 6, px: 16, py: 8, scrollY: true }, content),
      ...(current.progress.error ? [ui.text(current.progress.error, { key: "rotate-error", size: 12, color: "status-danger", selectable: true, wrap: true, px: 16, py: 6 })] : []),
      ui.divider({ key: "rotate-divider" }),
      footer,
    ])
  }

  function stepStateOf(w) {
    return logic.stepState(w.progress)
  }

  function firstLine(text) {
    const line = String(text || "").split("\n")[0]
    return line.length > 120 ? `${line.slice(0, 117)}…` : line
  }

  ctx.AddDialog({
    id: DIALOG,
    title: TITLE,
    size: "large",
    render(view) {
      // The typed title is part of the version, so the memo rebuilds while it changes.
      return view.Memo("rotate-dialog", `${refresh.Version()}:${progress.Version()}:${titleEditor.Version()}`, () => body(view))
    },
  })

  ctx.AddCommand({
    id: "rotate",
    title: "Session: Rotate to a new session",
    description: "Hand off this session to a fresh one step by step: handoff, replacement, repoint references, archive",
    keywords: "rotate handoff session context fresh replacement archive",
    section: "session",
    requiresSession: true,
    slash: { name: "rotate", arguments: true },
    run(input) {
      open(input)
    },
  })
})
