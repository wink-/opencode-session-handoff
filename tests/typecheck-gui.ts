// Type-checks gui/*.js against OpenCode Desktop's real plugin declarations with TypeScript.
//
//   bun tests/typecheck-gui.ts --dts <opencode.d.ts> --tsc <typescript/bin/tsc>
//
// The declarations are not kept in this repository; pass the ones for the contract in
// gui/plugin.toml (for example from the OpenCode v2.6.7 release's
// packages/desktop/plugins/opencode.d.ts). The default tests hold the scripts to the contract
// without TypeScript; this is the full prop/service check on the declarations themselves.
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function parseArgs(argv: string[]) {
  const out: { dts?: string; tsc?: string } = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dts") out.dts = argv[++i]
    else if (argv[i] === "--tsc") out.tsc = argv[++i]
    else {
      console.error("usage: bun tests/typecheck-gui.ts --dts <opencode.d.ts> --tsc <typescript/bin/tsc>")
      process.exit(argv[i] === "--help" || argv[i] === "-h" ? 0 : 2)
    }
  }
  if (!out.dts || !existsSync(out.dts)) {
    console.error("pass --dts <path to the release's packages/desktop/plugins/opencode.d.ts>")
    process.exit(2)
  }
  if (!out.tsc || !existsSync(out.tsc)) {
    console.error("pass --tsc <path to typescript/bin/tsc>")
    process.exit(2)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const dts = readFileSync(args.dts!, "utf8")

const declared = /^\/\/ OpenCode plugin contract (\d+)\.(\d+):/.exec(dts)
const manifest = readFileSync(join(root, "gui/plugin.toml"), "utf8")
const target = /^contract\s*=\s*"([^"]+)"$/m.exec(manifest)?.[1]
if (!declared) {
  console.error(`${args.dts} is not an OpenCode plugin declaration file`)
  process.exit(2)
}
if (!target) {
  console.error("gui/plugin.toml does not declare a contract")
  process.exit(2)
}
const [major, minor] = target.split(".").map(Number)
if (Number(declared[1]) !== major || Number(declared[2]) < minor) {
  console.error(`plugin.toml targets contract ${target}, but ${args.dts} declares ${declared[1]}.${declared[2]}`)
  process.exit(2)
}

const base = process.env.OPENCODE_TMP || tmpdir()
mkdirSync(base, { recursive: true })
const dir = mkdtempSync(join(base, "opencode-session-handoff-typecheck-"))
let status = 1
try {
  const copied = join(dir, "opencode.d.ts")
  copyFileSync(args.dts!, copied)
  const scripts = readdirSync(join(root, "gui")).filter((name) => name.endsWith(".js")).map((name) => join(root, "gui", name))
  const config = join(dir, "tsconfig.json")
  writeFileSync(
    config,
    JSON.stringify(
      {
        compilerOptions: {
          allowJs: true,
          checkJs: true,
          noEmit: true,
          strict: true,
          noImplicitAny: false,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          types: [],
          skipLibCheck: true,
          lib: ["ES2023"],
        },
        files: [copied, ...scripts],
      },
      null,
      2,
    ),
  )
  console.log(`type-checking gui/*.js against ${args.dts} (contract ${declared[1]}.${declared[2]}; plugin targets ${target})`)
  status = spawnSync(args.tsc!, ["--noEmit", "-p", config, "--pretty", "false"], { stdio: "inherit" }).status ?? 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (status === 0) console.log("typecheck passed")
process.exit(status)
