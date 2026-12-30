#!/usr/bin/env bash
# Automated tests for the plugin: Bun unit/wiring tests (mocks; temp dirs for handoffs), then the Desktop
# GUI suites with node (manifest + schema, and the wizard against a strict mock host). Node is looked up
# on PATH and in ~/.local/bin; without it the GUI suites are reported as skipped, not passed.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v bun >/dev/null 2>&1 || { echo "FAIL: bun is not on PATH" >&2; exit 1; }
bun test
NODE="$(command -v node || true)"
[[ -z "$NODE" && -x "$HOME/.local/bin/node" ]] && NODE="$HOME/.local/bin/node"
if [[ -n "$NODE" ]]; then
  "$NODE" tests/test-package.mjs
  "$NODE" tests/test-gui.mjs
else
  echo "SKIP: node is not installed; the GUI suites (tests/test-package.mjs, tests/test-gui.mjs) did not run" >&2
fi
