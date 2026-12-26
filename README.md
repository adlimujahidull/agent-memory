# agent-memory

Give every coding agent you use one shared, persistent project memory. **pi**, **Claude Code**, **Codex**, **opencode**, and **Antigravity** all read and write the same per-project markdown home (`~/.agent-memory/projects/<slug>/memory`), so context learned in one tool carries over to the next.

- **Zero runtime dependencies** — plain markdown files and a lightweight Node.js CLI.
- **Shared & per-project** — each repo gets its own memory home (with optional global memory across projects).
- **Automatic failure-learning** — captures recurring command/tool failures, writes session handoffs, and surfaces known fixes when errors recur.
- **Local & private** — everything stays on disk; no network calls, and secrets are automatically redacted.
- **Reversible** — one command unwires every hook and config edit without ever deleting your notes.

## Requirements

- **Node.js >= 20** and **git**
- **macOS or Linux** (Windows is not supported)
- Do not run under `sudo` — everything installs into `$HOME`.

## Quickstart

### Claude Code, Codex, opencode, and Antigravity

```sh
# Preview what will be wired (dry-run, writes nothing)
npx github:plaah/agent-memory#v0.2.0 init --print

# Wire detected harnesses non-interactively
npx github:plaah/agent-memory#v0.2.0 init --harnesses=claude-code,codex,opencode,antigravity --yes

# Verify installation (expect exit 0)
npx github:plaah/agent-memory#v0.2.0 doctor
```

> **Non-TTY note:** Always pass `--harnesses=...` and `--yes` in scripts or agent sessions; interactive prompts read EOF on non-TTY stdin.

Once installed, the CLI is copied to `~/.agent-memory/bin/cli.js`, so you can run `doctor`, `init`, or `remove` locally without touching the network.

### pi

```sh
pi install git:github.com/plaah/agent-memory@v0.2.0
# or from a local clone:
pi install /path/to/agent-memory
```

The pi extension registers the `memory` tool (`list`/`read`/`write`/`append`), injects `MEMORY.md` + `NOW.md` at session start, mirrors compaction summaries into `session-summaries/`, adds a `mem:<n>` status indicator, and provides a `/memory` hygiene audit command.

### From a local clone

```sh
git clone https://github.com/plaah/agent-memory.git
cd agent-memory && ./install.sh
```

Wires every detected harness and runs `doctor`. Pass `--harnesses=claude-code,codex` to select specific ones.

## Supported Agents & Wiring

`init` backs up every config file it touches (`<file>.bak-<epoch-ms>`) and records all changes in `~/.agent-memory/install-manifest.json` so `remove` can cleanly revert them.

| Agent | What gets wired |
| --- | --- |
| **Claude Code** | `SessionStart`, `PostToolUse`, and `SessionEnd` hooks in `~/.claude/settings.json`, `/memory-audit` command in `~/.claude/commands/memory-audit.md`, instruction block in `~/.claude/CLAUDE.md` |
| **Codex** | `SessionStart` hook in `~/.codex/hooks.json` (`session-start-codex.sh`), `/memory` prompt in `~/.codex/prompts/memory.md`, instruction block in `~/.codex/AGENTS.md` |
| **opencode** | Plugin in `~/.config/opencode/plugins/` (`memory_audit` tool, session-start digest, failure capture, and living handoff) |
| **Antigravity** | `SessionStart`, `PreInvocation`, `PostToolUse` (`run_command`), and `Stop` hooks in `~/.gemini/config/hooks.json`, `agent-memory-audit` skill in `~/.gemini/config/skills/agent-memory-audit/SKILL.md`, instruction block in `~/.gemini/GEMINI.md` |
| **pi** | Native extension loaded via `pi install` (no external config files edited) |

### Codex one-time hook approval

Codex silently skips untrusted hooks until approved. After running `init`, open the Codex TUI once, run `/hooks`, and approve `session-start-codex.sh`.

## How It Works

### Memory layout

```text
~/.agent-memory/                             # Override with AGENT_MEMORY_HOME
├── bin/                                     # Installed CLI & hook scripts
├── assets/                                  # Templates rendered at install time
├── global/memory/                           # Optional cross-project preferences & rules
└── projects/<slug>/memory/                  # One home per canonical repo root
    ├── MEMORY.md                            # Topic index ("- [Title](file.md) — hook")
    ├── NOW.md                               # Current-state digest
    ├── <topic>.md                           # One topic per file (kebab-case)
    ├── scratchpad/                          # Auto-captured failure logs (14-day TTL)
    ├── handoffs/                            # Session-end handoff summaries (14-day TTL)
    └── session-summaries/                   # Compaction summaries (pi / opencode)
```

Symlinks, subdirectories, and git worktrees are canonicalized to the repository root so every worktree shares one project memory home.

### Topic file format

Each topic file uses YAML frontmatter checked by `audit` and `doctor` for staleness (`NOW.md` > 7 days, `type/project` > 14 days, others > 30 days) and index consistency:

```markdown
---
name: release-signing-env
description: "How release signing env vars are configured"
tags:
  - type/reference
  - area/android
metadata:
  node_type: memory
  type: reference
  modified: 2026-10-05
---

Notes go here…
```

See [`examples/`](examples/) for a full worked example.

### Failure-learning & recall

When a tool or shell command fails, `agent-memory` automatically captures the failure into `memory/scratchpad/<session>.md` (deduped by normalized error signature, secrets redacted, 14-day TTL).

- **Recall on recurrence:** Captured failures are matched against your topic files (fast-path signature match + token-overlap fallback). On a match, a pointer to the known fix is surfaced immediately (pi notification, Claude Code `PostToolUse` context, Antigravity `PreInvocation` message).
- **Session handoffs:** At session end, unresolved failures and next steps are written to `memory/handoffs/<ts>.md` and surfaced at the next session start.
- **Distill:** `agent-memory doctor` and `agent-memory distill` highlight recurring failure signatures that should be promoted into durable topic files.

| Agent | Capture | Recall | Handoff | Distill |
| --- | --- | --- | --- | --- |
| **pi** | `tool_result` | Notification | `session_shutdown` | `doctor` / `distill` |
| **Claude Code** | `PostToolUse` (`Bash`) | `PostToolUse` context | `SessionEnd` | `doctor` / `distill` |
| **opencode** | `tool.execute.after` | `agent-memory search` | `session.idle` | `doctor` / `distill` |
| **Antigravity** | `PostToolUse` (`run_command`) | `PreInvocation` message | `Stop` | `doctor` / `distill` |
| **Codex** | — | `agent-memory search` | — | `doctor` / `distill` |

### MCP Server (optional)

`agent-memory` includes a zero-dependency stdio MCP server (`agent-memory mcp`) for any MCP-compatible client. Generate a ready-to-paste config snippet:

```sh
node ~/.agent-memory/bin/cli.js mcp --print-config
```

Exposed tools (all accept an optional `cwd` parameter, with `--cwd=<path>` as fallback):
- `memory_context` — read `NOW.md`, `MEMORY.md`, recent handoff pointer, and global digest.
- `memory_read` — list memory files or read a `.md` file (`project` or `global`).
- `memory_write` — atomic, file-locked write with auto-bootstrap, `metadata.modified` stamping, and optional `MEMORY.md` index upsert.
- `memory_search` — section-aware multi-term `AND` search across project and global topics.
- `memory_maintain` — run `audit`, `distill`, or `bootstrap`.

## CLI Reference

```text
agent-memory <command> [flags]
```

| Command | Description |
| --- | --- |
| `init` | Wire detected harnesses (`--harnesses=a,b`, `--yes`, `--print` dry-run, `--bootstrap`, `--adopt-legacy`). |
| `doctor` / `status` | Read-only health check of memory hygiene, pending migrations, and harness wiring. |
| `audit [memory-home]` | Run standalone markdown hygiene audit (exit `0` healthy, `1` issues, `2` unreadable). |
| `bootstrap [cwd]` | Idempotently scaffold `MEMORY.md` and `NOW.md` (`--json`). |
| `search <terms>` | Section-aware multi-term `AND` search across project and global topic files. |
| `distill [cwd]` | Surface recurring/resolved failure signatures as topic-file stubs (`--json`). |
| `mcp` | Start stdio MCP server (`--cwd=<path>`, `--print-config`). |
| `migrate` | Move legacy `~/.claude/projects/*/memory` homes into `~/.agent-memory`. |
| `debug-tail` | Tail redacted hook traces when `AGENT_MEMORY_DEBUG=1` (`--lines=N`, `--json`). |
| `remove` | Un-wire harnesses recorded in the manifest (`--harnesses=...`, `--purge-home`). |

## Configuration

### Custom home directory (`AGENT_MEMORY_HOME`)

Override the default `~/.agent-memory` root (for example, to sync notes via Dropbox or iCloud):

```sh
AGENT_MEMORY_HOME=~/Dropbox/agent-memory npx github:plaah/agent-memory#v0.2.0 init --harnesses=claude-code,codex,opencode --yes
```

`init` bakes the absolute path into wired hooks (since hook subprocesses often don't inherit shell profiles). Re-run `init` if you change `AGENT_MEMORY_HOME`, and avoid running `init` simultaneously from two machines against the same synced folder.

## Uninstall

```sh
npx github:plaah/agent-memory#v0.2.0 remove                    # un-wire all harnesses
npx github:plaah/agent-memory#v0.2.0 remove --harnesses=codex  # un-wire just one
```

`remove` reverts every wired hook, prompt, plugin, and instruction block while **keeping your memory files intact**. Pass `--purge-home` to also remove `~/.agent-memory/bin/` and temporary files (memory homes are still preserved). To delete everything including your notes: `rm -rf ~/.agent-memory` (and `pi remove agent-memory` if installed in pi).

## Known Limitations & FAQ

- **Some custom model gateways hide `SessionStart` injection:** Automatic session-start context is delivered using `developer`-role messages. If a model or OpenAI-compatible gateway drops `developer`-role messages, the automatic digest won't appear — however, your agent still reads the memory instructions in `CLAUDE.md` / `AGENTS.md` and can read the memory files directly.
- **Duplicate instructions in opencode:** opencode reads `~/.claude/CLAUDE.md` by default, which can duplicate the memory policy if you also use Claude Code. Set `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` in your shell to avoid duplication.
- **Is my memory private?** Yes. Everything is plain local markdown under `~/.agent-memory`. The CLI and hooks make zero network calls, and secret patterns are redacted before writing to scratchpads or debug logs.
- **Does it slow down session start?** Negligibly — it spawns one local Node process to read a few small markdown files, and always fails open (any error exits silently so your session never blocks).

## Development

```sh
npm run build        # compile TypeScript to dist/
npm test             # run test suite (node --test)
npm run verify-dist  # verify dist/ matches src/
```
