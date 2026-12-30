import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as path from "node:path"
import * as fs from "node:fs/promises"
import { validateOptions, OptionError, normalizeOutDir, DEFAULT_OUT_DIR } from "./src/options.ts"
import { estimateContext, jsonChars, LimitCache, limitFor, modelKey, parseModelList } from "./src/estimate.ts"
import { describeRedaction, looksLikeSecret, redact } from "./src/redact.ts"
import { Sentinel, warningText, observedPromptTokens, sessionAlias, RESET_MARGIN, INSTRUCTION_KEY } from "./src/sentinel.ts"
import { findLatestHandoff, handoffFileName, handoffProblem, inspectHandoff, normalizeHandoff, renderHandoff, writeHandoff } from "./src/handoff.ts"

const ENV = { path: { resolve: path.resolve }, home: "/home/tester" }
const D = { path, now: () => new Date("2026-12-26T15:00:00Z") }
const tempDirs: string[] = []
afterEach(() => { while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true }) })
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "session-handoff-")); tempDirs.push(d); return d }

describe("options", () => {
  test("defaults and outDir expansion", () => {
    const o = validateOptions(undefined, ENV)
    expect(o.warnAt).toBe(0.75)
    expect(o.criticalAt).toBe(0.9)
    expect(o.charsPerToken).toBe(4)
    expect(o.notify).toBe(true)
    expect(o.maxFieldChars).toBe(4000)
    expect(o.maxHandoffAgeMs).toBe(86_400_000)
    expect(o.outDir).toBe("/home/tester/.local/state/opencode/handoffs")
    expect(normalizeOutDir("~/handoffs", path, "/home/tester")).toBe("/home/tester/handoffs")
    expect(normalizeOutDir("/tmp/h", path, "/home/tester")).toBe("/tmp/h")
  })
  test("strict validation rejects unknown keys and bad values", () => {
    expect(() => validateOptions({ nope: 1 }, ENV)).toThrow(OptionError)
    expect(() => validateOptions({ warnAt: 0.9, criticalAt: 0.9 }, ENV)).toThrow(/warnAt must be below criticalAt/)
    expect(() => validateOptions({ warnAt: 0 }, ENV)).toThrow(/warnAt/)
    expect(() => validateOptions({ charsPerToken: 0 }, ENV)).toThrow(/charsPerToken/)
    expect(() => validateOptions({ notify: "yes" }, ENV)).toThrow(/notify/)
    expect(() => validateOptions({ exemptAgents: [1] }, ENV)).toThrow(/exemptAgents/)
    expect(() => validateOptions({ maxFieldChars: 0 }, ENV)).toThrow(/maxFieldChars/)
    expect(() => validateOptions({ maxItems: 1.5 }, ENV)).toThrow(/maxItems/)
    expect(() => validateOptions({ limitCacheMs: -5 }, ENV)).toThrow(/limitCacheMs/)
    expect(() => validateOptions({ outDir: "relative/dir" }, ENV)).toThrow(/outDir must be absolute/)
    expect(() => validateOptions({ log: "no" }, ENV)).toThrow(/log must be a function/)
    expect(() => validateOptions({ maxHandoffAgeMs: -1 }, ENV)).toThrow(/maxHandoffAgeMs/)
    expect(() => validateOptions({ maxHandoffAgeMs: 1.5 }, ENV)).toThrow(/maxHandoffAgeMs/)
    expect(() => validateOptions([], ENV)).toThrow(/must be an object/)
  })
  test("custom values are preserved and exemptAgents deduped", () => {
    const log = () => {}
    const o = validateOptions({ warnAt: 0.5, criticalAt: 0.8, charsPerToken: 3, notify: false, exemptAgents: ["a", "a", "b"], outDir: "/x", maxFieldChars: 10, maxItems: 2, limitCacheMs: 42, log }, ENV)
    expect(o).toMatchObject({ warnAt: 0.5, criticalAt: 0.8, charsPerToken: 3, notify: false, exemptAgents: ["a", "b"], outDir: "/x", maxFieldChars: 10, maxItems: 2, limitCacheMs: 42, log })
  })
})

describe("estimate and model limits", () => {
  test("estimates whole request tokens from JSON chars", () => {
    const e = estimateContext({ system: [{ type: "text", text: "abcd" }], messages: [{ role: "user", content: "efgh" }], tools: { a: { description: "x" } } }, 4)
    expect(e.chars).toBe(jsonChars([{ type: "text", text: "abcd" }]) + jsonChars([{ role: "user", content: "efgh" }]) + jsonChars({ a: { description: "x" } }))
    expect(e.tokens).toBe(Math.ceil(e.chars / 4))
    expect(jsonChars(undefined)).toBe(0)
    expect(estimateContext({ system: undefined, messages: undefined }, 4).tokens).toBe(0)
  })
  test("parses model lists and limits", () => {
    const list = parseModelList({ data: [{ providerID: "opencode", id: "a", limit: { context: 1000 } }, { providerID: "opencode", modelID: "b", limit: { context: 2000 } }] })
    expect(list).toHaveLength(2)
    expect(parseModelList([{ providerID: "x", id: "y" }])).toHaveLength(1)
    expect(parseModelList({ data: "bad" })).toEqual([])
    expect(limitFor(list, { providerID: "opencode", id: "a" })).toBe(1000)
    expect(limitFor(list, { providerID: "opencode", id: "b" })).toBe(2000)
    expect(limitFor(list, { providerID: "opencode", id: "missing" })).toBeNull()
    expect(modelKey({ providerID: "p", id: "m" })).toBe("p/m")
  })
  test("LimitCache caches and refreshes after TTL; failures keep prior list", async () => {
    let calls = 0, clock = 1000, fail = false
    const cache = new LimitCache(async () => {
      calls += 1
      if (fail) throw new Error("boom")
      return { data: [{ providerID: "p", id: "m", limit: { context: 100 } }] }
    }, 100, () => clock)
    expect(cache.age()).toBeNull()
    expect(await cache.get({ providerID: "p", id: "m" })).toBe(100)
    expect(calls).toBe(1)
    expect(await cache.get({ providerID: "p", id: "m" })).toBe(100)
    expect(calls).toBe(1)
    clock = 1101
    fail = true
    expect(await cache.get({ providerID: "p", id: "m" })).toBe(100)
    expect(calls).toBe(2)
    fail = false
    expect(await cache.get({ providerID: "p", id: "m" })).toBe(100)
    expect(calls).toBe(3)
    expect(cache.age()).toBe(0)
  })
})

describe("redaction", () => {
  test("redacts tokens, keys, labelled secrets and keeps ordinary text", () => {
    const text = [
      "token gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "key sk-abcdefghijklmnopqrstuvwx",
      "Authorization: Bearer abcdefghijklmnopqrstuvwx",
      "password=hunter2secret",
      "github_pat_1234567890abcdefghij",
      "https://user:pass@example.com/path",
      "AKIAABCDEFGHIJKLMNOP",
      "normal text here",
    ].join("\n")
    const r = redact(text)
    expect(r.total).toBeGreaterThanOrEqual(7)
    expect(r.text).not.toContain("gho_")
    expect(r.text).not.toContain("sk-abcdef")
    expect(r.text).not.toContain("hunter2secret")
    expect(r.text).not.toContain("user:pass")
    expect(r.text).toContain("normal text here")
    expect(describeRedaction(r.counts)).toContain("redacted")
    expect(describeRedaction({})).toBe("no secret found")
  })
  test("redacts environment-style labels, server password, cookies, query signatures and extra token shapes", () => {
    const vectors = [
      "npm_abcdefghijklmnopqrstuvwxyz012345",
      "- password: correct horse battery staple",
      "DB_PASSWORD=hunter2abc",
      "export GITHUB_TOKEN=glpat-abcdef12-3456789abcdef",
      "SECRET_KEY=django-insecure-xyz123abc",
      "GOOGLE_CLIENT_SECRET=GOCSPX-abcDEF123-ghi",
      "OPENCODE_SERVER_PASSWORD=A1b2C3d4E5f6G7h8I9j0K1l2M3n4",
      "server password A1b2C3d4E5f6G7h8I9j0K1l2M3n4",
      "CF_API_TOKEN=abcDEF123ghi456jkl789mno012pqr3",
      "tskey-auth-kskipcase-abcdefghijklmnopqrstuvwxyz",
      "Cookie: session=abcDEF123ghi456jkl789mno",
      "https://x.blob.core.windows.net/c?sv=2024-01-01&sig=abc%2FDEF%3D",
    ]
    for (const vector of vectors) {
      const r = redact(vector)
      expect(r.total).toBeGreaterThan(0)
      expect(r.text).not.toContain("hunter2abc")
      expect(r.text).not.toContain("glpat-")
      expect(r.text).not.toContain("django-insecure-")
      expect(r.text).not.toContain("GOCSPX-")
      expect(r.text).not.toContain("A1b2C3")
      expect(r.text).not.toContain("abcDEF123")
      expect(r.text).not.toContain("kskipcase")
      expect(r.text).not.toContain("abc%2FDEF")
      expect(r.text).not.toContain("horse battery")
      expect(r.text).not.toContain("abcdefghijklmnopqrstuvwxyz012345")
    }
    expect(describeRedaction({})).toBe("no secret found")
  })
  test("clean text with words like tokenizer/passwordless is not over-redacted", () => {
    const r = redact("The tokenizer never stores a passwordless session key")
    expect(r.total).toBe(0)
    expect(r.text).toBe("The tokenizer never stores a passwordless session key")
  })

  test("ordinary sentences keep their prose while the secret vectors stay caught", () => {
    const prose = [
      "Goal: ship the redaction fix by Friday.",
      "State: 41 tests pass; two fail on arm64.",
      "The secret is that the build cache lives outside the workspace.",
      "Password rotation is owned by the platform team.",
      "Token usage dropped after compaction (120k of 200k).",
      "Decided to keep the API key in the password manager, never in files.",
      "Cookie consent banner was removed in commit ab12cd3.",
      "Next step: ask the owner whether the access key should be scoped to one bucket.",
      "Evidence: curl -s https://example.com/health returns 200 in 40 ms.",
      "The server password is printed once at startup; it is not stored.",
      "Open question: was the password reset before or after the incident?",
      "Private key handling stays in the ssh-agent.",
      "See https://example.com/docs?page=2&key=name for the syntax.",
      "Set-Cookie handling moved to middleware/http.go.",
      "The npm_token test uses a fake value.",
      "Run bun test, then git push (never --force).",
      "Query: SELECT * FROM tokens WHERE expired = 1;",
      "secret_key rotation is quarterly.",
      "Decision: pwd is the project root, not the worktree.",
      "tokens: 120k of 200k used",
      "export TOKEN_COUNT=120000 in the harness",
      "the secret is out of the bag: the flag was inverted",
      "Secret: none recorded.",
    ]
    for (const sentence of prose) expect(redact(sentence).text).toBe(sentence)
    // Every value below is invented for this test. The Stripe-shaped one is assembled at runtime so secret
    // scanning on a public repository does not flag the fixture itself.
    const stripeKey = ["sk", "live", "abcdefghijklmnopqrstuvwxyz012345"].join("_")
    const secrets: [string, string][] = [
      ["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz\n-----END OPENSSH PRIVATE KEY-----", "b3BlbnNz"],
      ["Authorization: Bearer abcdefghij1234567890", "abcdefghij1234567890"],
      ['"password": "hunter2abc"', "hunter2abc"],
      ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghij"],
      ["github_pat_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_abcdef"],
      ["sk-ant-abcdefghijklmnopqrstuvwxyz0123456789", "sk-ant-abcdefgh"],
      ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz0123456789", "eyJhbGciOiJIUzI1NiJ9"],
      ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
      ["AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7"],
      ["xoxb-123456789012-abcdefghij", "xoxb-123456789012"],
      ["AIzaSyA1234567890abcdefghijklmnopqrstuv", "AIzaSyA1234567890"],
      ["npm_abcdefghijklmnopqrstuvwxyz012345", "npm_abcdefghij"],
      ["hf_abcdefghijklmnopqrstuvwxyz012345", "hf_abcdefghijkl"],
      [stripeKey, stripeKey.slice(0, 20)],
      ["postgres://app:hunter2@db.example.com:5432/app", "hunter2"],
      ["Private-Token: glpat-abcdef12-3456789abcdef", "glpat-abcdef12"],
      ["DATABASE_URL=postgres://app:hunter2@db.example.com:5432/app", "hunter2"],
      ["- password: correct horse battery staple", "horse battery staple"],
      ["DB_PASSWORD=hunter2abc", "hunter2abc"],
      ["export GITHUB_TOKEN=glpat-abcdef12-3456789abcdef", "glpat-abcdef12"],
      ["SECRET_KEY=django-insecure-xyz123abc", "django-insecure"],
      ["GOOGLE_CLIENT_SECRET=GOCSPX-abcDEF123-ghi", "GOCSPX-abcDEF123"],
      ["OPENCODE_SERVER_PASSWORD=A1b2C3d4E5f6G7h8I9j0K1l2M3n4", "A1b2C3d4E5f6"],
      ["server password A1b2C3d4E5f6G7h8I9j0K1l2M3n4", "A1b2C3d4E5f6"],
      ["CF_API_TOKEN=abcDEF123ghi456jkl789mno012pqr3", "abcDEF123ghi456"],
      ["tskey-auth-kskipcase-abcdefghijklmnopqrstuvwxyz", "abcdefghijklmnopqrstuvwxyz"],
      ["Cookie: session=abcDEF123ghi456jkl789mno", "abcDEF123ghi456"],
      ["https://x.blob.core.windows.net/c?sv=2024-01-01&sig=abc%2FDEF%3D", "abc%2FDEF%3D"],
    ]
    for (const [text, value] of secrets) {
      const r = redact(text)
      expect(r.total).toBeGreaterThan(0)
      expect(r.text).not.toContain(value)
    }
    expect(secrets).toHaveLength(28)
  })

  test("webhook addresses, curl user:password pairs, signed query parameters and more labels are redacted", () => {
    // Every value below is invented for this test. The webhook address is assembled at runtime so secret
    // scanning on a public repository does not flag the fixture itself.
    const slackWebhook = ["https://hooks.slack.com/services/", "T0A1B2C3D/", "B0A1B2C3D/", "abcdef0123456789abcdef01"].join("")
    const secrets: [string, string][] = [
      ["curl -u admin:hunter2secret https://example.com/v2", "hunter2secret"],
      ["curl --user 'admin:hunter2secret' https://example.com", "hunter2secret"],
      [`POST ${slackWebhook}`, "abcdef0123456789abcdef01"],
      ["webhook https://discord.com/api/webhooks/123456789012345678/AbCdEf0123456789_-abcdefghij", "AbCdEf0123456789"],
      ["https://example.com/sas?sv=2024-01-01&X-Amz-Signature=abcdef0123456789abcdef0123456789", "abcdef0123456789abcdef0123456789"],
      ["https://accounts.google.com/o/oauth2/auth?client_id=1&client_secret=GOCSPX-abcDEF123-ghi", "GOCSPX"],
      ["STRIPE_SIGNING_KEY=whsec_abcdefghijklmnopqrstuvwxyz0123456789", "whsec_"],
      ["ssh_key: -----BEGIN OPENSSH PRIVATE KEY-----", "BEGIN"],
      ["LICENSE_KEY=ABCD-EFGH-IJKL-MNOP", "ABCD-EFGH"],
    ]
    for (const [text, value] of secrets) {
      const r = redact(text)
      expect(r.total).toBeGreaterThan(0)
      expect(r.text).not.toContain(value)
    }
    expect(redact(`POST ${slackWebhook}`).counts["webhook-url"]).toBe(1)
    expect(redact("curl -u admin:hunter2secret https://example.com/v2").counts["basic-auth-flag"]).toBe(1)
    const prose = [
      "Run curl -u with the service account from the vault.",
      "The webhook is https://example.com/hooks/receiver for tests.",
      "Use ssh keys, not passwords, for the fleet.",
      "The signing key rotation is quarterly.",
      "Encrypt the volume, then attach it.",
      "See https://example.com/docs?api_key=name for the parameter list.",
      "Sorted with sort -u on the name column: it worked.",
      "Upgrade with -u on the package: npm i -g bun.",
      "The license key dialog is confusing.",
    ]
    for (const sentence of prose) expect(redact(sentence).text).toBe(sentence)
  })
  test("redaction is idempotent: nothing a rule matches survives a first pass", () => {
    const vectors = [
      "token gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "Authorization: Bearer abcdefghijklmnopqrstuvwx",
      "password=hunter2secret",
      "https://user:pass@example.com/path?sig=abc%2FDEF%3D",
      "curl -u admin:hunter2secret https://example.com",
      "STRIPE_SIGNING_KEY=whsec_abcdefghijklmnopqrstuvwxyz0123456789",
      "- password: correct horse battery staple",
      "Cookie: session=abcDEF123ghi456jkl789mno",
    ]
    for (const text of vectors) {
      const once = redact(text)
      expect(once.total).toBeGreaterThan(0)
      expect(looksLikeSecret(once.text)).toBe(false)
      expect(redact(once.text)).toEqual({ text: once.text, counts: {}, total: 0 })
    }
  })

  test("private key blocks are removed without leaving the body", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nSECRETKEYDATASHOULDNOTSURVIVE\n-----END PRIVATE KEY-----"
    const r = redact(`before\n${key}\nafter`)
    expect(r.text).not.toContain("SECRETKEYDATA")
    expect(r.counts["private-key"]).toBe(1)
  })
})

describe("sentinel context levels", () => {
  const options = () => validateOptions({ outDir: "/tmp/unused" })
  const limits = async () => 1000
  test("warn then critical once each; clear with hysteresis; model-change clears", async () => {
    const s = new Sentinel(options(), limits)
    let o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 700, now: 1 })
    expect(o.actions).toEqual([])
    expect(o.state?.level).toBe("ok")
    o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 800, now: 2 })
    expect(o.actions.map((a) => a.type)).toEqual(["notify"])
    expect(o.actions[0]).toMatchObject({ type: "notify", level: "warn" })
    expect(s.status("ses_1").recommendation).toBe("handoff-now")
    o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 950, now: 3 })
    expect(o.actions.map((a) => a.type)).toEqual(["notify"])
    expect(o.actions[0]).toMatchObject({ type: "notify", level: "critical" })
    expect(s.status("ses_1").recommendation).toBe("rotate-now")
    // 70% is within warnAt - RESET_MARGIN (0.70 boundary is <= 0.70) => cleared after being non-ok? Wait 0.75-0.05=0.70; 700/1000=0.7 clears.
    o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 690, now: 4 })
    expect(o.actions.map((a) => a.type)).toEqual(["clear"])
    expect(o.actions[0]).toMatchObject({ reason: "below-threshold" })
    // warn again, then change model -> clear first
    await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 800, now: 5 })
    o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m2" }, tokens: 800, now: 6 })
    expect(o.actions.map((a) => a.type)).toEqual(["clear", "notify"])
    expect(o.actions[0]).toMatchObject({ reason: "model-changed" })
  })
  test("exempt agents are ignored; unknown limit reports unknown-limit", async () => {
    const s = new Sentinel(validateOptions({ exemptAgents: ["free"] }), async () => null)
    const o = await s.observe({ sessionID: "ses_1", agent: "free", model: { providerID: "p", id: "m" }, tokens: 999999, now: 1 })
    expect(o).toEqual({ state: null, ratio: null, actions: [] })
    const o2 = await s.observe({ sessionID: "ses_2", agent: "build", model: { providerID: "p", id: "m" }, tokens: 100, now: 1 })
    expect(o2.actions).toEqual([])
    expect(s.status("ses_2").recommendation).toBe("unknown-limit")
    expect(s.status("ses_1", true).recommendation).toBe("exempt")
  })
  test("observed prompt tokens feed the estimate and handoff path is recorded/forgotten", async () => {
    const s = new Sentinel(options(), async () => 1000)
    await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 100, now: 1 })
    s.noteStep("ses_1", { input: 800, cache: { read: 50, write: 0 } })
    const o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m" }, tokens: 100, now: 2 })
    expect(o.ratio).toBeCloseTo(0.85)
    expect(s.status("ses_1").recommendation).toBe("handoff-now")
    expect(observedPromptTokens({ input: 1, cache: { read: 2, write: 3 } })).toBe(6)
    expect(observedPromptTokens(undefined)).toBeNull()
    s.recordHandoff("ses_1", "/tmp/h.md", 3)
    expect(s.handoffPath("ses_1")).toBe("/tmp/h.md")
    expect(s.forget("ses_1")).toBe(true)
    expect(s.handoffPath("ses_1")).toBeNull()
  })
  test("warning text names size and instructions; session alias hides id", () => {
    expect(warningText("critical", 950, 1000, 0.95)).toContain("CRITICAL")
    expect(warningText("warn", 800, 1000, 0.8)).toContain("session_handoff_write")
    const alias = sessionAlias("ses_secret_123456")
    expect(alias.startsWith("s-")).toBe(true)
    expect(alias).not.toContain("ses_")
    expect(INSTRUCTION_KEY).toContain("session-handoff")
  })
})

describe("estimate calibration and compaction", () => {
  const options = () => validateOptions({ outDir: "/tmp/unused" })
  const model = { providerID: "p", id: "m" }
  test("provider prompt counts calibrate the estimate and floor it; the source says which won", async () => {
    const s = new Sentinel(options(), async () => 1000)
    await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 600, now: 1 })
    expect(s.status("ses_1").source).toBe("payload")
    // The provider counted 750 for a request the payload estimate put at 600: the estimate runs 25% low.
    s.noteStep("ses_1", { input: 750, cache: { read: 0, write: 0 } })
    let o = await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 600, now: 2 })
    expect(o.ratio).toBeCloseTo(0.75)
    expect(o.actions[0]).toMatchObject({ type: "notify", level: "warn" })
    expect(s.status("ses_1")).toMatchObject({ calibration: 1.25, source: "provider", observedInput: 750, steps: 1 })
    // A larger request: the scaled estimate (700 x 1.25) is now above the provider's last count.
    o = await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 700, now: 3 })
    expect(o.ratio).toBeCloseTo(0.875)
    expect(s.status("ses_1")).toMatchObject({ source: "calibrated", estimate: 700, tokens: 875 })
    // Compaction: the payload drops to under 60% of the previous request, so the old count is dropped.
    o = await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 200, now: 4 })
    expect(o.actions).toEqual([{ type: "clear", reason: "context-shrank" }])
    expect(s.status("ses_1")).toMatchObject({ observedInput: null, source: "calibrated" })
    expect(s.status("ses_1").ratio).toBeCloseTo(0.25)
  })
  test("a compacted event drops the provider count; a model change drops count and calibration", async () => {
    const s = new Sentinel(options(), async () => 1000)
    await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 900, now: 1 })
    // No cache counts reported: still a prompt size.
    s.noteStep("ses_1", { input: 950 })
    expect(s.status("ses_1").observedInput).toBe(950)
    expect(observedPromptTokens({ input: 950 })).toBe(950)
    expect(observedPromptTokens({ input: NaN, cache: { read: 1, write: 1 } })).toBeNull()
    expect(observedPromptTokens({ output: 5 })).toBeNull()
    s.noteCompacted("ses_1")
    expect(s.status("ses_1").observedInput).toBeNull()
    expect(s.status("ses_1").calibration).toBeCloseTo(950 / 900)
    s.noteStep("ses_1", { input: 950 })
    const o = await s.observe({ sessionID: "ses_1", agent: "build", model: { providerID: "p", id: "m2" }, tokens: 900, now: 2 })
    expect(o.actions.map((a) => a.type)).toEqual(["clear", "notify"])
    expect(s.status("ses_1")).toMatchObject({ model: "p/m2", observedInput: null, calibration: null, source: "payload", tokens: 900 })
  })
  test("calibration is smoothed between steps and held within range; requests since a handoff are counted", async () => {
    const s = new Sentinel(options(), async () => 1000)
    await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 100, now: 1 })
    s.noteStep("ses_1", { input: 1000 })
    expect(s.status("ses_1").calibration).toBe(5)
    s.noteStep("ses_1", { input: 100 })
    expect(s.status("ses_1").calibration).toBe(3)
    expect(s.status("ses_1").steps).toBe(2)
    expect(s.status("ses_1").stepsSinceHandoff).toBeNull()
    s.recordHandoff("ses_1", "/tmp/h.md", 5)
    expect(s.status("ses_1")).toMatchObject({ stepsSinceHandoff: 0, handoffWrittenAt: 5 })
    await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 100, now: 6 })
    await s.observe({ sessionID: "ses_1", agent: "build", model, tokens: 100, now: 7 })
    expect(s.status("ses_1").stepsSinceHandoff).toBe(2)
    expect(s.status("ses_1").lastSeenAt).toBe(7)
  })
  test("a very large, fragmented request is measured once as a whole", () => {
    const fragments = Array.from({ length: 4000 }, (_, index) => ({ role: index % 2 ? "user" : "assistant", content: [{ type: "text", text: "x".repeat(250) }] }))
    const tools = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`tool_${index}`, { description: "y".repeat(300), parameters: { type: "object" } }]))
    const e = estimateContext({ system: [{ type: "text", text: "z".repeat(50_000) }], messages: fragments, tools }, 4)
    expect(e.messageChars).toBe(jsonChars(fragments))
    expect(e.toolChars).toBe(jsonChars(tools))
    expect(e.tokens).toBe(Math.ceil(e.chars / 4))
    expect(e.chars).toBeGreaterThan(1_000_000)
    // One unserializable element does not blank the list: the others still count.
    expect(estimateContext({ system: undefined, messages: [undefined, { a: 1n }, { b: "x".repeat(40) }] }, 4).messageChars).toBeGreaterThan(40)
  })
})

describe("handoff files on disk", () => {
  const write = (dir: string, sessionID: string, now: Date, deps: Partial<typeof fs> = {}) =>
    writeHandoff({ raw: { goal: "g", state: "s", next_steps: "n" }, meta: { sessionID }, options: validateOptions({ outDir: dir }, ENV), deps: { fs: { ...fs, ...deps } as any, path: path as any, now: () => now } })
  test("inspect reports size, age, emptiness and the owning session", async () => {
    const dir = tempDir()
    const r = await write(dir, "ses_disk_123456", new Date("2026-12-26T15:00:00Z"))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const deps = { fs: fs as any, path: path as any, now: () => new Date() }
    const info = await inspectHandoff(deps, r.path)
    expect(info).toMatchObject({ exists: true, isFile: true, empty: false, sessionID: "ses_disk_123456" })
    expect(info.size).toBeGreaterThan(100)
    expect(typeof info.modifiedAt).toBe("number")
    expect(await inspectHandoff(deps, join(dir, "nope.md"))).toEqual({ exists: false, isFile: false, size: null, modifiedAt: null, empty: false, sessionID: null })
    expect(await inspectHandoff(deps, dir)).toMatchObject({ exists: true, isFile: false })
    const now = info.modifiedAt! + 1000
    expect(handoffProblem(info, now, 86_400_000)).toBeNull()
    expect(handoffProblem(info, now, 500)).toBe("stale")
    expect(handoffProblem(info, now, 0)).toBeNull()
    expect(handoffProblem({ ...info, empty: true }, now, 86_400_000)).toBe("empty")
    expect(handoffProblem({ ...info, exists: false }, now, 86_400_000)).toBe("missing")
    expect(handoffProblem({ ...info, isFile: false }, now, 86_400_000)).toBe("missing")
  })
  test("the newest handoff naming the session is found; another session's file with the same alias is skipped", async () => {
    const dir = tempDir()
    const deps = { fs: fs as any, path: path as any, now: () => new Date() }
    const o = validateOptions({ outDir: dir }, ENV)
    const older = await write(dir, "ses_find_123456", new Date("2026-12-26T15:00:00Z"))
    const newer = await write(dir, "ses_find_123456", new Date("2026-12-26T15:30:00Z"))
    expect((await findLatestHandoff(deps, o, "ses_find_123456"))?.path).toBe(newer.ok ? newer.path : "")
    expect(await findLatestHandoff(deps, o, "ses_nobody_000000")).toBeNull()
    // Same alias in the name, but the header names another session: an alias collision must not pass.
    const foreign = join(dir, handoffFileName(new Date("2026-12-26T16:00:00Z"), "ses_find_123456"))
    await fs.writeFile(foreign, renderHandoff({ sessionID: "ses_other_999999" }, { goal: ["g"], state: ["s"], decisions: [], evidence: [], open_questions: [], next_steps: ["n"] }, new Date()))
    expect((await findLatestHandoff(deps, o, "ses_find_123456"))?.path).toBe(newer.ok ? newer.path : "")
    expect(await findLatestHandoff({ ...deps, fs: {} as any }, o, "ses_find_123456")).toBeNull()
    expect(await findLatestHandoff(deps, { outDir: join(dir, "missing") }, "ses_find_123456")).toBeNull()
  })
  test("a new outDir is private, same-millisecond writes get distinct names, and an unreadable file is not kept", async () => {
    const base = tempDir()
    const dir = join(base, "handoffs")
    const same = new Date("2026-12-26T15:00:00.000Z")
    const one = await write(dir, "ses_same_123456", same)
    const two = await write(dir, "ses_same_123456", same)
    expect(one.ok && two.ok).toBe(true)
    if (one.ok && two.ok) {
      expect(one.path).not.toBe(two.path)
      expect(two.fileName.startsWith("2026-12-26-150000001Z-")).toBe(true)
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700)
      expect((await fs.readdir(dir)).filter((name) => name.includes(".tmp-"))).toEqual([])
    }
    const unreadable = await write(dir, "ses_same_123456", same, { readFile: async () => "" })
    expect(unreadable).toEqual({ ok: false, error: "the handoff file did not read back after writing; nothing was kept" })
    expect((await fs.readdir(dir)).sort()).toHaveLength(2)
  })
})

describe("handoff writing", () => {
  const options = (extra: Record<string, unknown> = {}) => validateOptions({ outDir: "/tmp/unused", maxItems: 3, maxFieldChars: 20, ...extra })
  test("validates required fields, unknown fields, caps and redacts", () => {
    expect(normalizeHandoff({}, options())).toEqual({ ok: false, error: "goal is required and cannot be empty" })
    expect(normalizeHandoff({ goal: "g", state: "s", next_steps: "n", bogus: "x" }, options())).toEqual({ ok: false, error: 'unknown field "bogus"' })
    expect(normalizeHandoff({ goal: 5, state: "s", next_steps: "n" }, options())).toEqual({ ok: false, error: "goal must be a string or an array of strings" })
    expect(normalizeHandoff({ goal: "x".repeat(21), state: "s", next_steps: "n" }, options())).toEqual({ ok: false, error: "goal item exceeds 20 characters" })
    expect(normalizeHandoff({ goal: ["a", "b", "c", "d"], state: "s", next_steps: "n" }, options())).toEqual({ ok: false, error: "goal has 4 items; the maximum is 3" })
    const ok = normalizeHandoff({ goal: "g", state: "s", next_steps: "n", decisions: ["use token gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"] }, options({ maxFieldChars: 100 }))
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.total).toBeGreaterThanOrEqual(1)
      expect(ok.fields.decisions[0]).not.toContain("gho_")
      expect(ok.fields.goal).toEqual(["g"])
    }
  })
  test("renders markdown and writes into outDir with a date/alias filename", async () => {
    const dir = tempDir()
    const o = validateOptions({ outDir: dir }, ENV)
    const now = new Date("2026-12-26T15:00:00Z")
    const r = await writeHandoff({
      raw: { goal: "Ship it", state: "Built", next_steps: ["Run eval"], open_questions: "Should we publish?", evidence: "tests 1/1" },
      meta: { sessionID: "ses_test_123456", agent: "build", model: { providerID: "p", id: "m" }, directory: "/work", tokens: 800, limit: 1000, ratio: 0.8 },
      options: o,
      deps: { fs: fs as any, path: path as any, now: () => now },
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.fileName).toMatch(/^2026-12-26-150000000Z-s-[0-9a-f]{6}-handoff\.md$/)
      expect(path.dirname(r.path)).toBe(dir)
      const md = readFileSync(r.path, "utf-8")
      expect(md).toContain("## Goal")
      expect(md).toContain("Ship it")
      expect(md).toContain("## Next steps")
      expect(md).toContain("- Run eval")
      expect(md).toContain("800 / 1000 tokens (80%)")
      expect(md).toContain("Should we publish?")
      expect(r.redaction.description).toBe("no secret found")
    }
    expect(handoffFileName(now, "ses_test_123456")).toBe(r.ok ? r.fileName : "")
  })
  test("two handoffs at different times get unique names, mode 600 and atomic rename target", async () => {
    const dir = tempDir()
    const o = validateOptions({ outDir: dir }, ENV)
    const base = { raw: { goal: "g", state: "s", next_steps: "n" }, meta: { sessionID: "ses_dup_123456" }, options: o }
    const one = await writeHandoff({ ...base, deps: { fs: fs as any, path: path as any, now: () => new Date("2026-12-26T15:00:00.000Z") } })
    const two = await writeHandoff({ ...base, deps: { fs: fs as any, path: path as any, now: () => new Date("2026-12-26T15:00:00.500Z") } })
    expect(one.ok && two.ok).toBe(true)
    if (one.ok && two.ok) {
      expect(one.path).not.toBe(two.path)
      const mode = (await fs.stat(one.path)).mode & 0o777
      expect(mode).toBe(0o600)
    }
  })
  test("a failed rename removes the temp file and returns a refusal that names no path", async () => {
    const dir = tempDir()
    const o = validateOptions({ outDir: dir }, ENV)
    const failing = { ...fs, rename: async () => { throw Object.assign(new Error(`EACCES: permission denied, rename '${dir}/a' -> '${dir}/b'`), { code: "EACCES" }) } }
    const result = await writeHandoff({ raw: { goal: "g", state: "s", next_steps: "n" }, meta: { sessionID: "ses_fail_123456" }, options: o, deps: { fs: failing as any, path: path as any, now: () => new Date("2026-12-26T15:00:00.000Z") } })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain("EACCES")
      expect(result.error).not.toContain(dir)
    }
    expect((await fs.readdir(dir)).filter((name) => name.includes(".tmp-"))).toEqual([])
  })
  test("an unwritable outDir returns a refusal instead of throwing", async () => {
    const dir = tempDir()
    await fs.writeFile(join(dir, "file"), "x")
    const o = validateOptions({ outDir: join(dir, "file", "nested") }, ENV)
    const result = await writeHandoff({ raw: { goal: "g", state: "s", next_steps: "n" }, meta: { sessionID: "ses_fail_123456" }, options: o, deps: { fs: fs as any, path: path as any, now: () => new Date("2026-12-26T15:00:00.000Z") } })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain("ENOTDIR")
      expect(result.error).not.toContain(dir)
    }
  })
  test("renders None recorded for optional empty sections and handles unknown model", () => {
    const fields = { goal: ["g"], state: ["s"], decisions: [], evidence: [], open_questions: [], next_steps: ["n"] }
    const md = renderHandoff({ sessionID: "ses_1", tokens: null, limit: null, ratio: null }, fields, new Date("2026-12-26T00:00:00Z"))
    expect(md).toContain("Model: unknown")
    expect(md).toContain("_None recorded._")
    expect(md).toContain("Context estimate: unknown / unknown tokens (unknown)")
  })
})
