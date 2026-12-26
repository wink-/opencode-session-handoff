#!/usr/bin/env bash
# Local development check: unit tests, then the plugin loaded in a disposable OpenCode server
# (fresh configuration, a free local port, nothing of the host's own OpenCode touched).
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/test.sh
if command -v opencode >/dev/null 2>&1 || [[ -x "$HOME/.opencode/bin/opencode" ]]; then
  bash scripts/isolated-load.sh
else
  echo "SKIP: opencode is not installed here; scripts/isolated-load.sh needs it" >&2
fi
