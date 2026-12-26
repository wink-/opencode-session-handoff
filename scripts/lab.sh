#!/usr/bin/env bash
# Local development check: no server, credentials or external services needed.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/test.sh
