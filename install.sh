#!/bin/sh
# One-step installer for a zip/checkout: wires every detected harness, then runs doctor. Extra args go to `init`.
set -e
cd "$(dirname "$0")"
[ "$(id -u)" != 0 ] || { echo "Don't run as root/sudo — it writes root-owned config files."; exit 1; }
node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' 2>/dev/null || { echo "Node >= 20 is required."; exit 1; }

out=$(node dist/cli.js init --yes "$@" 2>&1) || { echo "$out"; echo "init failed — send me the output above."; exit 1; }
echo "$out"
case "$out" in *"nothing to do"*)
  echo "No harness detected (no ~/.claude, ~/.codex, ~/.config/opencode or ~/.gemini/config yet). Start your agent once, or run: ./install.sh --harnesses=claude-code"
  exit 1;;
esac
node dist/cli.js doctor || { echo "doctor reported problems above — send me the output."; exit 1; }

cat <<MSG

Done. Start a new session in your project to see the memory context.
- Codex: open the TUI once, run /hooks, approve session-start-codex.sh (one-time).
- pi:    pi install "$(pwd)"   (keep this folder; pi loads the extension from it)
- Undo:  node ~/.agent-memory/bin/cli.js remove   (your notes are kept)
MSG
