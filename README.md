# agent-memory

Give every coding agent you use one shared, persistent project memory. pi, Claude Code, Codex, and opencode all read and write the same per-project markdown home (`~/.agent-memory/projects/<slug>/memory`) — context picked up in one tool is there in the next.

- **Zero runtime dependencies** — plain markdown files plus a small Node CLI.
- **Per-project** — every working directory gets its own memory home, keyed by a slug of the cwd (`/Users/me/My App` → `-Users-me-My-App`).
- **Fail-open** — hooks and injections never block a session; any error degrades to "no memory".
- **No secrets** — the memory policy records names/status only, never values.
- **Fully reversible** — one-liner uninstall: `npx github:plaah/agent-memory#v0.2.0 remove` reverts every wired change; memory files are never deleted (details in [Uninstall](#uninstall)).

## Prerequisites

- Node >= 20 and git.
- **Don't run under sudo** — everything installs into your `$HOME`; sudo would write root-owned config files that break your tools later.

> Syntax note: pi's `git:` spec uses `@<tag>` (`git:github.com/plaah/agent-memory@v0.2.0`); npm's `github:` spec uses `#<tag>` (`npx github:plaah/agent-memory#v0.2.0`).

## Quick install (zip or checkout)

```sh
cd agent-memory && ./install.sh     # or: sh install.sh
```

Wires every detected harness (claude-code, codex, opencode), then runs `doctor`. Pass `--harnesses=claude-code,codex` to pick specific ones. For pi, run `pi install "$(pwd)"` and keep the folder.

## Quickstart

### pi

```sh
pi install git:github.com/plaah/agent-memory@v0.2.0
# or from a local checkout:
pi install /path/to/agent-memory
```

The pi extension registers the **`memory` tool** (list/read/write/append), injects `MEMORY.md` + `NOW.md` at session start, mirrors compaction summaries into `session-summaries/`, adds a `mem:<n>` status line, and provides a **`/memory`** command that runs a full hygiene audit.

### Claude Code, Codex, opencode

```sh
# preview what will be wired (writes nothing)
npx github:plaah/agent-memory#v0.2.0 init --print

# wire all three harnesses non-interactively
npx github:plaah/agent-memory#v0.2.0 init --harnesses=claude-code,codex,opencode --yes
```

> Never run a bare `init` from a non-TTY (scripts, agents): interactive prompts get EOF and silently select nothing. Always pass `--harnesses=…` and `--yes`.

Once installed, re-running `init` from the installed CLI avoids the network entirely:

```sh
node ~/.agent-memory/bin/cli.js init --harnesses=claude-code,codex,opencode --yes
```

### Verify it works

```sh
npx github:plaah/agent-memory#v0.2.0 doctor   # expect exit 0
```

Then: if codex was wired, do the one-time `/hooks` trust approval (below). Finally start a new session in your project and confirm the memory context (`MEMORY.md` / `NOW.md` digest) appears. To undo everything: `npx github:plaah/agent-memory#v0.2.0 remove`.

## What it changes on your machine

- **3 harness config files edited, each with a timestamped backup** (`<file>.bak-<epoch-ms>`): `~/.claude/settings.json` (SessionStart hook), `~/.codex/hooks.json` (SessionStart hook), and the opencode plugin copy at `~/.config/opencode/plugins/`. Instruction text is also appended as marked blocks to `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`, plus small prompt/command files.
- **Install manifest** at `~/.agent-memory/install-manifest.json` records exactly what was wired (per harness: files, edits, backups) — `remove` reverses it.
- **Bin copy**: the CLI is copied to `~/.agent-memory/bin/`, so hooks keep working after the clone is deleted.
- **Runtime footprint**: exactly one local `node` process at session start, reading a few `.md` files. Nothing leaves the machine.

## Per-harness wiring

| Harness | What gets wired |
|---|---|
| claude-code | `SessionStart` hook in `~/.claude/settings.json` (replaces any legacy hand-wired hook), `~/.claude/commands/memory-audit.md`, instruction text in `~/.claude/CLAUDE.md` |
| codex | SessionStart group in `~/.codex/hooks.json` pointing at `<homeRoot>/bin/session-start-codex.sh`, `~/.codex/prompts/memory.md`, instruction text in `~/.codex/AGENTS.md` |
| opencode | plugin at `~/.config/opencode/plugins/` (memory_audit tool + session-start health note) |

## Codex: one-time `/hooks` trust approval (mandatory)

Codex trusts hooks **per-hook**: a freshly wired hook is skipped **silently** until you approve it. After running `init`, start the codex TUI once and run:

```
/hooks
```

and approve the `session-start-codex.sh` entry. Until you do, the session-start injection quietly doesn't run (memory read/write still works; only automatic context injection is missing). This approval is one-time per hook path.

## `AGENT_MEMORY_HOME` override

The home root is `~/.agent-memory` by default. Override it for isolated installs, tests, or a synced location:

```sh
AGENT_MEMORY_HOME=~/Dropbox/agent-memory npx github:plaah/agent-memory#v0.2.0 init --harnesses=claude-code,codex,opencode --yes
```

The env var is honored at **install time**: `init` bakes the ABSOLUTE home root into the wired hooks — the claude-code `settings.json` hook command is written as `AGENT_MEMORY_HOME="<root>" node "<root>/bin/cli.js" session-start`, the codex `hooks.json` entry points at `<root>/bin/…`, and the codex wrapper script is rendered with both the path and `AGENT_MEMORY_HOME=<root>` baked in. Hook invocations do **not** read `AGENT_MEMORY_HOME` from their (inherited) environment: hook exec and the codex TUI don't inherit your shell profile, so a runtime env lookup would silently resolve the wrong home. The opencode plugin bakes the root the same way; an `AGENT_MEMORY_HOME` set when opencode starts still overrides it.

Consequence: **re-run `init` after changing `AGENT_MEMORY_HOME`** so the new root is re-baked into every hook/script, and for pi export it in your shell profile before launching (pi resolves the home at runtime).

## CLI reference

```
agent-memory <command> [flags]
```

| Command | Purpose |
|---|---|
| `init` | Migrate legacy homes, copy the bin, wire harnesses. Interactive pick over detected harnesses by default; `--harnesses=a,b` to choose; `--yes` to skip prompts (never deletes anything); `--bootstrap` also scaffolds `MEMORY.md` and `NOW.md` in the current project's memory home. `--adopt-legacy` moves a superseded opencode plugin (`claude-memory.ts` / `harness-memory.ts`) aside to `*.bak-<ts>`; `remove` restores it. |
| `init --print` | Dry-run: emit the install plan, write nothing. |
| `remove` | Un-wire all harnesses listed in the manifest (kept: manifest, bin, memory homes — your data is never deleted). `--harnesses=` filters. `--purge-home` additionally deletes `<homeRoot>/bin/`, `assets/`, and `debug.log*` — the manifest and ALL memory homes (`projects/` and `global/`) are still kept. |
| `doctor` / `status` | Health report / one-line status: pending legacy-home migrations (reported, never performed — run `agent-memory migrate`), project + global memory audit, per-harness wiring checks (and split-memory-alias warnings). Read-only. Exits non-zero on wiring errors or audit problems. |
| `audit [memory-home]` | Standalone hygiene audit (used by `/memory` prompts and hooks; defaults to the current project's memory home). Exit 0 = healthy, 1 = problems, 2 = home unreadable. |
| `bootstrap [cwd]` | Idempotently scaffold `MEMORY.md` and `NOW.md` in the canonical memory home for `cwd` (defaults to `process.cwd()`). Supports `--json`. |
| `distill [cwd]` | Scan scratchpads, latest handoff, and topic files for recurring/resolved failure signatures and emit actionable topic-file stubs + `MEMORY.md` index lines. Supports `--json`. |
| `search <terms>` | Section-aware multi-term AND search across project and global topic files (`file: line` hits, ranked by heading/density). |
| `mcp` | Zero-dependency stdio MCP server exposing 5 tools (`memory_context`, `memory_read`, `memory_write`, `memory_search`, `memory_maintain`). Supports `--cwd=<path>` and `--print-config`. |
| `debug-tail` | Tail the redacted hook debug log (`<homeRoot>/debug.log`, written only when `AGENT_MEMORY_DEBUG=1`). Supports `--lines=N` and `--json`. |
| `migrate` | Move legacy `~/.claude/projects/*/memory` homes into the shared root. |
| `session-start` / `session-start-codex` / `capture` / `handoff` | Internal hook entry points (fail-open: errors → exit 0, empty stdout). `capture` and `handoff` feed the failure-learning loop (see below) — JSON on stdin. |

> Rename note: agent-memory was previously named `harness-memory`. Old `harness-memory` marked blocks (config.toml, CLAUDE.md/AGENTS.md) are auto-recognized for clean migration and uninstall; re-running `init` replaces them in place.

> Path-resolution note: `agent-memory` canonicalizes symlinks (`realpath`, e.g. `/tmp` → `/private/tmp` on macOS) and git worktrees/subdirectories to the canonical repository root before slugifying, with backwards-compatible fallback to pre-existing non-canonical homes (and a `split-memory-alias` warning in `doctor` if both exist).

## The developer-role caveat (models/gateways that drop developer messages)

Claude Code and Codex receive the session-start memory context as part of the conversation setup that all models see. But some models or OpenAI-compatible gateways drop `developer`-role messages, and the injected SessionStart context rides on one. With such models/gateways the injected context is **invisible**: the model never sees MEMORY.md/NOW.md at session start, even though the hook ran fine.

The universal fallback path is unaffected: the instruction text written into `AGENTS.md` (Codex) / `CLAUDE.md` (Claude Code) is plain file content the model always reads, and it directs the model to the memory home explicitly. If you use a developer-role-dropping model, rely on that path (or ask it to read the memory home at the start of a session).

**opencode: one policy channel.** The opencode plugin's `MEMORY_POLICY` — the same shared instruction text the other harnesses get, baked in at `init` — (plus the injected MEMORY.md/NOW.md digest) is the only memory-policy source for opencode; it does not rely on opencode's `~/.claude/CLAUDE.md` fallback. opencode reads that file by default, so you would get the Claude Code instruction block twice. Set `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` in your shell to stop opencode reading `~/.claude/CLAUDE.md`. The plugin bakes the memory home at `init` (`AGENT_MEMORY_HOME` still overrides it), and `doctor` reports `stale, re-run init` when the installed plugin or Codex hook no longer matches the current template.

## Memory home layout

```
<homeRoot>/                                  # ~/.agent-memory (AGENT_MEMORY_HOME overrides)
├── bin/                                     # cli.js + hook scripts copied by init
├── assets/                                  # content-asset templates (rendered at install time)
├── global/memory/                           # optional cross-project type/user & type/feedback tier
├── debug.log                                # optional redacted hook trace (only when AGENT_MEMORY_DEBUG=1)
└── projects/<slug>/memory/                  # one memory home per canonical project root
    ├── MEMORY.md                            # index: one "- [Title](file.md) — hook" line per topic
    ├── NOW.md                               # current-state digest: what's active right now
    ├── <topic>.md                           # one topic per file, kebab-case, .md
    ├── scratchpad/                          # auto-captured failure events + pending recall (14-day TTL)
    ├── handoffs/                            # end-of-session handoff summaries (14-day TTL)
    └── session-summaries/                   # pi/opencode: compaction summaries
```

### File format standard

Every topic file starts with YAML frontmatter; the audit (`doctor`, `/memory`) checks `metadata.modified` staleness (NOW.md > 7 days, type/project > 14, else 30) and index↔disk consistency:

```markdown
---
name: <filename-without-ext>
description: "<one-line summary>"
tags:
  - type/<feedback|reference|project|user>
  - area/<ios|android|flutter|...>
metadata:
  node_type: memory
  type: <feedback|reference|project|user>
  modified: <ISO date>
---

body…
```

After creating a topic file, add one line to `MEMORY.md`: `- [Title](file.md) — one-line hook.` Files whose index entry says "keep this file current" must be updated when their state changes. A full worked example lives in [`examples/`](examples/).

## Failure-learning loop (phase 1)

agent-memory auto-captures failure-shaped tool events (nonzero exits, tool
errors) into `memory/scratchpad/<session>.md` — deduped by normalized
signature, secrets redacted, 14-day TTL. At session end it renders
`memory/handoffs/<ts>.md` (unresolved failures, suggested next step), and the
next session start surfaces a pointer when failures were left unresolved.
`doctor` gains an advisory "lesson candidates" section: signatures that
recurred across sessions and later stopped (or repeat without a matching
topic file) are nagged for promotion into durable topic files.

| Harness | Capture | Handoff | Distill |
| --- | --- | --- | --- |
| pi | ✓ tool_result | ✓ session_shutdown | ✓ doctor |
| Claude Code | ✓ PostToolUse (`Bash`) | ✓ SessionEnd | ✓ doctor (session-start) |
| opencode | ✓ tool.execute.after (text heuristic) | ✓ living handoff on session.idle | ✓ doctor |
| Codex | — (no tool events) | — | ✓ doctor |

### Failure recall (phase 2)

When a failure is captured (see the loop above), recall searches project and global topic
files using fast-path signature matching with a token-overlap fallback. On a match, a
known-fix pointer is delivered: a notify in pi and a `PostToolUse` context injection in
Claude Code. opencode and codex have no injection surface — there, recall is silent; use
`agent-memory search` to look up known fixes manually:

```sh
agent-memory search <terms>   # section-aware multi-term AND search over project + global topic files
```

### Manual verification (interactive Claude Code required)

Headless `claude -p` registers no hooks, so verify the live payload once:

1. In an interactive CC session in this repo, run a failing command, e.g. `bash -c "exit 3"` wrapped so PostToolUse fires (any Bash tool call with nonzero exit).
2. Check `memory/scratchpad/` gained an entry (proves payload field names: `tool_name`, `tool_input.command`, `tool_response.{stdout,stderr,exitCode|exit_code}`, `session_id`, `cwd`).
3. With a topic file containing the normalized signature, confirm the recall pointer appears in context (PostToolUse `hookSpecificOutput.additionalContext`).
4. If (3) fails but (2) passes, CC's PostToolUse may not support additionalContext in the installed version — recall falls back to silent, file an issue, surface via `agent-memory search` only.

## MCP Server (optional)

`agent-memory` can also run as a zero-dependency stdio MCP server (`agent-memory mcp`) alongside the lifecycle hooks (hybrid model: hooks handle automatic `SessionStart` injection, failure capture, recall, and handoff; MCP gives any MCP-compatible client structured, locked read/write/search/audit tools).

Generate a ready-to-paste `mcpServers` config pointing at your installed `bin/cli.js`:

```sh
node ~/.agent-memory/bin/cli.js mcp --print-config
```

Exposed tools:
- `memory_context` — read `NOW.md`, `MEMORY.md`, recent handoff kickoff pointer, and global digest.
- `memory_read` — list memory files or read a specific `.md` file (`project` or `global`).
- `memory_write` — atomic, file-locked write with auto-bootstrap, auto `metadata.modified` stamping, and optional `MEMORY.md` index upsert (`index_line`).
- `memory_search` — section-aware multi-term AND search across project and global topics.
- `memory_maintain` — run `audit`, `distill`, or `bootstrap`.

Every tool accepts an optional `cwd` parameter (recommended when the MCP server is registered globally across workspaces); `--cwd=<path>` sets the default fallback.

## FAQ

**Is my memory private?** Yes. Memory is local plaintext markdown under `~/.agent-memory`; nothing is uploaded or sent anywhere — the CLI and hooks never make network calls. The no-secrets policy (names/status only, never values) also keeps tokens and passwords out of the files.

**What if I use multiple machines?** Point `AGENT_MEMORY_HOME` at a directory your machines already sync (e.g. `~/Dropbox/agent-memory`), then re-run `init` on each machine so the absolute root is baked into that machine's hooks. Don't run `init` on two machines at once against the same home.

**Does it slow down session start?** Negligibly: one local `node` process spawns and reads a few small `.md` files. And it's fail-open — if anything errors, the hook exits silently and your session starts normally without memory.

**What happens on the first session?** It starts empty. The memory home is created by `init`, but content appears as you work: the audit and session-start reads simply show nothing until topics exist, and the files fill in as sessions end.

**Can I use it with models/gateways that drop `developer`-role messages?** Mostly — see [the developer-role caveat](#the-developer-role-caveat-modelsgateways-that-drop-developer-role-messages): injected session-start context is invisible to developer-role-dropping models/gateways, but the instruction-text fallback path works everywhere.

## Uninstall

```sh
npx github:plaah/agent-memory#v0.2.0 remove          # un-wire every harness in the manifest
npx github:plaah/agent-memory#v0.2.0 remove --harnesses=codex   # just one
```

`remove` reverts exactly what `init` wired (hook entries, marked instruction blocks, plugin file, `/memory` prompts) and leaves the manifest, the bin copy, and **all memory files** in place. `remove --purge-home` additionally deletes the bin copy and stray home-root files (manifest and memory homes still kept). To fully purge, remove the home root afterwards: `rm -rf ~/.agent-memory` (or your `AGENT_MEMORY_HOME`), and for pi: `pi remove agent-memory`.

## Verified versions

- **codex 0.155.0** — hook wiring + `/hooks` trust flow verified against this version.
- **node >= 20** — required (uses current-node built-ins and `node:test`; `type: module` throughout).
- pi — verified against `@earendil-works/pi-coding-agent` 0.85.x.

## Development

```sh
npm run build     # tsc -p tsconfig.json → dist/ (committed)
npm test          # node --test test/
```

Strict TypeScript, zero runtime dependencies (`typebox` is a peerDependency only for the pi extension, which pi bundles). Windows is out of scope.
