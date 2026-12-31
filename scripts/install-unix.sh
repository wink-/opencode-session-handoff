#!/usr/bin/env bash
# Installs or updates the opencode-session-handoff Desktop GUI plugin for OpenCode Desktop on Linux and macOS.
#
# Downloads gui/plugin.toml, gui/init.js and gui/rotate.js from a ref (main, a tag or a commit) of the public
# repository into the plugin folder OpenCode Desktop scans beside its data directory:
#   Linux:   ~/.local/share/rune-opencode/plugins/opencode-session-handoff
#   macOS:   ~/Library/Application Support/rune-opencode/plugins/opencode-session-handoff
# That folder is a Desktop user tier (plugin_host/runtime/sources.rs, `scan_roots`), separate from the server's
# own ~/.config/opencode/plugins, so the server never tries to load the GUI half.
# Afterwards reload plugins in Desktop (Settings > Extensions > Plugins > Reload, or restart Desktop) and enable
# the plugin when Desktop asks; it requests server-write and server-rpc.
#
# Usage: scripts/install-unix.sh [ref]     (default: main)
# Rollback: delete the plugin folder printed by this script (or run it again with the previous ref).
set -euo pipefail

ref="${1:-main}"
id="opencode-session-handoff"
case "$(uname -s)" in
  Linux) base="${XDG_DATA_HOME:-$HOME/.local/share}" ;;
  Darwin) base="$HOME/Library/Application Support" ;;
  *) echo "unsupported system: $(uname -s); on Windows use scripts/install-windows.ps1" >&2; exit 1 ;;
esac
dest="$base/rune-opencode/plugins/$id"
base_url="https://raw.githubusercontent.com/wink-/opencode-session-handoff/$ref/gui"

mkdir -p "$dest"
for file in plugin.toml init.js rotate.js; do
  curl -fsSL "$base_url/$file" -o "$dest/$file"
done
version="$(grep -m1 '^version' "$dest/plugin.toml" | cut -d'"' -f2)"

echo "installed $id $version ($ref) into $dest"
echo "next: Settings > Extensions > Plugins > Reload in OpenCode Desktop, then enable it when prompted (server-write, server-rpc)"
