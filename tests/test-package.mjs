// Checks what OpenCode Desktop relies on in the package layout and GUI manifest:
// - exports["./gui-experimental"] resolves to gui/plugin.toml,
// - plugin.toml satisfies the release's own plugin.schema.json (digest recorded),
// - the desktop-read files in gui/ are only plugin.toml and *.js,
// - the capabilities the GUI scripts need are asked for, and no others,
// - the GUI scripts call the server the way the manifest says (RPC + mutating requests, scoped to the session).

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { loadContract } from "./contract.mjs"
import { parseToml } from "./manifest.mjs"
import { validate } from "./schema.mjs"
import { usedConstructors } from "./tools/extract-contract.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => readFileSync(join(root, rel), "utf8")
const contract = loadContract()
const pkg = JSON.parse(read("package.json"))
const manifest = parseToml(read("gui/plugin.toml"))
const release = contract.label.match(/@ (v\d+\.\d+\.\d+)\)/)
const SCHEMA = `tests/contracts/plugin.schema.${release ? release[1] : "unknown"}.json`

const schemaBytes = readFileSync(join(root, SCHEMA))
const recorded = read(`tests/contracts/plugin.schema.${release ? release[1] : "unknown"}.sha256`).trim()
assert.match(recorded, /^[0-9a-f]{64}$/, "tests/contracts: the schema's digest file is malformed")
assert.equal(createHash("sha256").update(schemaBytes).digest("hex"), recorded, `${SCHEMA} differs from the release's file: take it again from the release, never edit it`)
const problems = validate(manifest, JSON.parse(schemaBytes.toString("utf8")))
assert.deepEqual(problems, [], `gui/plugin.toml does not satisfy ${SCHEMA}:\n  ${problems.join("\n  ")}`)

assert.equal(manifest.id, "opencode-session-handoff")
assert.equal(manifest.name, "Session handoff")
assert.match(manifest.version, /^\d+\.\d+\.\d+$/, "gui/plugin.toml: version is semver")
assert.match(manifest.contract, /^\d+\.\d+$/, "gui/plugin.toml: contract is MAJOR.MINOR")
const [major, minor] = manifest.contract.split(".").map(Number)
const [haveMajor, haveMinor] = contract.version.split(".").map(Number)
assert.ok(haveMajor === major && haveMinor >= minor, `gui/plugin.toml targets contract ${manifest.contract}; the allowlist is from ${contract.version}`)
// The wizard posts prompts, creates a session and patches automations and metadata (server-write), and calls the
// server plugin's RPC (server-rpc). Nothing else is asked for.
assert.deepEqual(manifest.capabilities, ["server-write", "server-rpc"], "gui/plugin.toml: the wizard needs exactly these capabilities")
assert.deepEqual(
  (manifest.stores || []).map((store) => [store.name, store.scope]),
  [["rotate", "session"]],
  "gui/plugin.toml: one session store, rotate",
)
assert.equal(manifest.os, undefined, "gui/plugin.toml: all Desktop platforms are supported")
assert.equal(manifest.entry, undefined, "entry defaults to init.js")

const init = read("gui/init.js")
const logic = read("gui/rotate.js")
assert.match(init, /Server\.RpcAsync\(\s*logic\.RPC_ID,\s*method,\s*input,/, "gui/init.js: the server RPC is called with an explicit input")
assert.match(init, /Server\.RequestAsync\(\s*method,\s*path,\s*body,\s*scope\(session\)/, "gui/init.js: server requests are scoped to the session's server and directory")
assert.match(init, /Store\.SessionValue\(\s*logic\.STORE,/, "gui/init.js: the session store is read")
assert.match(init, /slash:\s*\{\s*name:\s*"rotate",\s*arguments:\s*true\s*\}/, "gui/init.js: /rotate takes the target model as its words")
assert.match(init, /requiresSession:\s*true/, "gui/init.js: the command needs a routed session")
assert.doesNotMatch(init, /archived:\s*true/, "gui/init.js: the GUI never archives through a bare PATCH; only the server RPC rotate does")
assert.match(logic, /delivery:\s*"queue"/, "gui/rotate.js: prompts are queued, never steered into a running turn")
assert.doesNotMatch(logic + init, /password|token=|Authorization/i, "the GUI scripts carry no credential handling")

// --- package.json ------------------------------------------------------------------------------------
assert.equal(pkg.name, manifest.id, "package.json name and plugin.toml id must match")
assert.equal(pkg.version, manifest.version, "package.json version and plugin.toml version must match")
assert.equal(pkg.type, "module", 'package.json: "type" is "module"; the GUI scripts are CommonJS')
const guiExport = pkg.exports && pkg.exports["./gui-experimental"]
assert.equal(typeof guiExport, "string", 'package.json: exports["./gui-experimental"] is required')
assert.equal(basename(guiExport), "plugin.toml", 'exports["./gui-experimental"] must resolve to a file named plugin.toml')
assert.ok(statSync(join(root, guiExport)).isFile(), `package.json: ${guiExport} does not exist`)
assert.equal(pkg.exports["."], "./index.ts", "package.json: the server plugin entry remains exported")

// --- the GUI folder -----------------------------------------------------------------------------------
const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [relative(join(root, "gui"), path).split(/[\\/]/).join("/")]
  })
const READ_BY_DESKTOP = /^(plugin\.toml|[^/]+\.js|locales\/[^/]+\.json|icons\/[^/]+\.svg)$/
for (const file of files(join(root, "gui"))) {
  assert.match(file, READ_BY_DESKTOP, `gui/${file}: Desktop reads only plugin.toml, *.js, locales/*.json and icons/*.svg`)
}
assert.ok(files(join(root, "gui")).includes("init.js"), "gui/init.js is missing")
const provided = new Set(["@opencode/plugin", "@opencode/ui"])
const inFolder = new Set(files(join(root, "gui")).filter((file) => file.endsWith(".js")).map((file) => `./${file.replace(/\.js$/, "")}`))
for (const file of files(join(root, "gui")).filter((name) => name.endsWith(".js"))) {
  for (const [, id] of read(`gui/${file}`).matchAll(/\brequire\(\s*"([^"]+)"\s*\)/g)) {
    assert.ok(provided.has(id) || inFolder.has(id), `gui/${file}: requires "${id}", which is neither the host's nor a module of the folder`)
  }
}
assert.match(logic, /^"use strict"/m, "gui/rotate.js is plain CommonJS")

// --- the allowlist covers every constructor the window half uses -------------------------------------
for (const name of usedConstructors(join(root, "gui"))) {
  assert.ok(contract.has(name), `tests/contracts does not cover ui.${name}(); re-run tests/tools/extract-contract.mjs`)
}

console.log(`package tests passed (gui/plugin.toml ${manifest.id}@${manifest.version}, contract ${manifest.contract}, satisfies ${SCHEMA})`)
