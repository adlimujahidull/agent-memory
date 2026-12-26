import { join } from "node:path";
import { nodeBin } from "./nodebin.js";
/**
 * Canonical memory instruction text, ported from the battle-tested copy in
 * ~/.pi/agent/extensions/claude-memory.ts (MEMORY_POLICY) and
 * ~/.codex/AGENTS.md (session start/end workflow).
 *
 * - `instructionText()` renders the generic, parameterized template (the
 *   canonical form; `<homeRoot>` placeholders).
 * - `instructionText(root)` bakes the RESOLVED concrete home root — the same
 *   root commandString bakes — so a custom AGENT_MEMORY_HOME user gets text
 *   that agrees with the hook injection instead of a split-brain
 *   `~/.agent-memory` reference.
 */
export function instructionText(root) {
    const homeSection = root
        ? [
            `The memory root for this machine (baked at install time):`,
            "",
            "```",
            root,
            "```",
            "",
        ].join("\n")
        : "";
    const homeRule = root
        ? `home = \`${root}/projects/<slug>/memory\``
        : "home = `~/.agent-memory/projects/<slug>/memory` (override the root with the `AGENT_MEMORY_HOME` env var)";
    const globalHome = root ? `${root}/global/memory` : "<homeRoot>/global/memory";
    const doctor = root
        ? `"${nodeBin()}" "${join(root, "bin", "cli.js")}" audit <memory-home>`
        : "node <homeRoot>/bin/cli.js audit <memory-home>";
    return `# Shared memory (pi / Claude Code / Codex / opencode / Antigravity)

You share a persistent markdown memory home across coding agents (pi, Claude Code, Codex, opencode, Antigravity). It is plain markdown files — read and edit them with your normal file tools.

## Memory home

${homeSection}The home is per-project, keyed by cwd like Claude Code does:

- slug = cwd with every non-alphanumeric char replaced by \`-\`, i.e. \`cwd.replace(/[^a-zA-Z0-9]/g, "-")\`
- ${homeRule}

For cross-project \`type/user\` or \`type/feedback\` rules that apply across all projects, use \`${globalHome}\`.

Path canonicalization: \`agent-memory\` resolves symlinks (\`realpath\`, e.g. \`/tmp/x\` → \`/private/tmp/x\` on macOS) and git worktrees/subdirectories to the git repo root before computing the slug. If that directory does not exist for a given cwd, there is no memory yet for that project — only create one (plus \`MEMORY.md\`) when you learn a durable fact worth keeping.

## Session start

If the memory home exists: read \`NOW.md\` (current-state digest) and scan
\`MEMORY.md\` (index of topic files with "Read when:" triggers). Read any topic
file relevant to the task. Never re-derive facts already recorded there.

## Session end (before you write your final answer to the user)

Update memory when any of these happened:
- the user corrected you or stated a preference/convention → save it as a feedback/reference topic file. Do not wait to be asked.
- you learned a durable, non-obvious project fact (verified commands, gotchas, architecture decisions) that is NOT derivable from reading the code or docs → save it.
- status of ongoing work changed (MR state, test counts, blockers, reviewer feedback) → update the matching ticket/topic file. Files whose index entry says "keep this file current" MUST be updated before the session ends whenever their state changed.
- \`NOW.md\` is the current-state digest: update it when what's active right now changes.

When NOT to write memory:
- Ephemeral session details, one-off task progress that will be stale tomorrow.
- Secrets, tokens, passwords — record names/lengths/status only, never values.
- Anything already documented in CLAUDE.md or obvious from the code. Memory is for what the code can't tell you.
- Do not create duplicate topics: always check \`MEMORY.md\` first and update the existing file instead.

Rules:
- Rewrite-not-append: topic files state the CURRENT truth; history older than the last two states is dropped.
- One topic per file, kebab-case filename ending in \`.md\`.
- Frontmatter on every topic file, like the existing ones:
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
  Update \`metadata.modified\` on every change.
- New topic file → add one line to \`MEMORY.md\`: \`- [Title](file.md) — one-line hook. Read when: <trigger>\`. Keep \`MEMORY.md\` pointers accurate when topics change.
- On promotion (scratchpad entry or handoff → topic file): include \`source: <scratchpad-or-handoffs-relative-path>\` in the frontmatter (doctor uses it to nag re-verification).
- Write memory files in English — concise, factual. Brief. No secrets (names/status only, never values).
- \`NOW.md\` is a digest, max ~35 lines, no changelog entries.
- Nothing is deleted unless superseded or duplicated.

## Health audit

Run the doctor from any directory:

\`\`\`bash
${doctor}
\`\`\`

Exit 0 = healthy, 1 = problems found, 2 = the memory home could not be read.
Staleness thresholds: \`NOW.md\` 7 days,
\`type/project\` 14, others 30 — fix flagged files or explicitly re-date them.
`;
}
