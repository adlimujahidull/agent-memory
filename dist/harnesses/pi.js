/**
 * agent-memory — pi extension.
 *
 * Ported from the hand-wired ~/.pi/agent/extensions/claude-memory.ts +
 * ~/.pi/agent/extensions/memory/index.ts pair, now backed by the shared
 * agent-memory home (~/.agent-memory/projects/<slug>/memory, env override
 * AGENT_MEMORY_HOME) instead of the legacy Claude Code location.
 *
 *  1. session_start: connects to the project's memory home, notifies, and
 *     sets a `mem` status line with a hygiene summary.
 *  2. before_agent_start: injects MEMORY.md (index) + NOW.md (current-state
 *     digest) once per session as a persistent message, and appends the
 *     memory policy to the system prompt every turn.
 *  3. session_compact: persists compaction summaries to session-summaries/
 *     (mirrors Claude Code's PreCompact hook).
 *  4. `memory` tool: list/read/write/append access to topic files.
 *  5. /memory command: full hygiene audit report.
 *
 * `typebox` is a peerDependency ("*") — pi bundles and provides it at runtime.
 */
import { Type } from "typebox";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditDir, renderReport } from "../core/audit.js";
import { bootstrapMemoryHome } from "../core/bootstrap.js";
import { debugTrace } from "../core/debug.js";
import { buildDistillPlan } from "../core/distill.js";
import { atomicWriteFileSync } from "../core/fsutil.js";
import { kickoffPointer } from "../core/handoff.js";
import { existingGlobalMemoryHome, existingMemoryHomeFor, globalMemoryHome, memoryHomeFor } from "../core/paths.js";
import { topicFiles } from "../core/recall.js";
import { searchTopicsAcross } from "../core/search.js";
import { appendMemoryFileInDir, assertSafeFilename, listMemoryFilesInDir, readMemoryFileInDir, writeMemoryFileInDir, } from "../core/store.js";
import { registerCapture, registerHandoff } from "./pi-loop.js";
function readIfExists(path) {
    try {
        return readFileSync(path, "utf-8");
    }
    catch {
        return null;
    }
}
function listTopicFiles(dir) {
    return topicFiles(dir).sort();
}
function countAuditIssues(dir) {
    const result = auditDir(dir);
    if (!result)
        return 0;
    return result.report.report.filter((f) => f.issues.length > 0).length + result.report.indexProblems.length;
}
/**
 * Memory behavior policy, mirroring how Claude Code manages this same memory
 * dir. Injected into the system prompt every turn so all agents follow one
 * standard and the files stay compatible.
 */
const MEMORY_POLICY = `
## Persistent memory (memory tool)

You share a persistent memory directory with Claude Code, Codex, opencode, and Antigravity (canonicalized by git repo root / realpath, plus \`global/memory\` for cross-project \`type/user\` or \`type/feedback\` rules). Follow these rules.

### When to write or update memory
- The user corrects you, or states a preference/convention → save it as a feedback/reference file (use \`scope: "global"\` for cross-project user/feedback conventions). Do not wait to be asked.
- You learn a durable, non-obvious project fact (verified commands, gotchas, architecture decisions) that is NOT derivable from reading the code or CLAUDE.md → save it.
- Status of ongoing work changes (MR state, test counts, blockers, reviewer feedback) → update the matching ticket/topic file. Files whose index entry says "keep this file current" MUST be updated before the session ends whenever their state changed.
- NOW.md is the current-state digest: update it when what's active right now changes.

### When NOT to write memory
- Ephemeral session details, one-off task progress that will be stale tomorrow.
- Secrets, tokens, passwords — record names/lengths/status only, never values.
- Anything already documented in CLAUDE.md or obvious from the code. Memory is for what the code can't tell you.
- Do not create duplicate topics: always check MEMORY.md / 'list' (or 'search') first and update the existing file instead.
- The scratchpad/ subdirectory holds auto-captured failure events for recent sessions; consult it when debugging or before retrying a failed command. Do not hand-edit it; promote durable lessons into topic files instead (with \`source: scratchpad/...\`).

### File format standard (match existing files exactly)
- One topic per file, kebab-case filename ending in .md.
- New files start with YAML frontmatter like the existing ones:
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
- After creating a topic file, add one line to MEMORY.md: - [Title](file.md) — one-line hook. Keep MEMORY.md pointers accurate when topics change.
- Write memory files in English, concise, factual.
`;
export default function (pi) {
    let memoryDir = null;
    let globalDir = null;
    let injected = false;
    // Memory-loop capture reads memoryDir/globalDir via the closures below;
    // they are updated on session_start and /memory bootstrap.
    registerCapture(pi, () => memoryDir, () => globalDir);
    registerHandoff(pi, () => memoryDir);
    pi.on("session_start", async (_event, ctx) => {
        memoryDir = existingMemoryHomeFor(ctx.cwd);
        globalDir = existingGlobalMemoryHome();
        injected = false;
        if (!memoryDir && !globalDir) {
            debugTrace("pi:session_start", { harness: "pi", cwd: ctx.cwd, note: "no memory home" });
            return;
        }
        const projectTopics = memoryDir ? listTopicFiles(memoryDir) : [];
        const globalTopics = globalDir ? listTopicFiles(globalDir) : [];
        const totalTopics = projectTopics.length + globalTopics.length;
        const warnings = (memoryDir ? countAuditIssues(memoryDir) : 0) +
            (globalDir ? countAuditIssues(globalDir) : 0);
        const label = memoryDir ? `${projectTopics.length} topic files${globalDir ? ` + ${globalTopics.length} global` : ""}` : `${globalTopics.length} global topic files`;
        ctx.ui.notify(`agent-memory: connected (${label})`, "info");
        ctx.ui.setStatus("memory", warnings === 0 ? `mem:${totalTopics}` : `mem:${totalTopics} ${warnings}⚠`);
        debugTrace("pi:session_start", {
            harness: "pi",
            cwd: ctx.cwd,
            note: `connected (${label}, warnings=${warnings})`,
        });
    });
    // Inject the memory index once per session as a persistent message, and
    // append the memory policy to the system prompt on every turn.
    pi.on("before_agent_start", async (event, ctx) => {
        if (!memoryDir && !globalDir)
            return;
        const systemPrompt = event.systemPrompt + "\n" + MEMORY_POLICY;
        if (injected)
            return { systemPrompt };
        injected = true;
        const index = memoryDir ? readIfExists(join(memoryDir, "MEMORY.md")) : null;
        const now = memoryDir ? readIfExists(join(memoryDir, "NOW.md")) : null;
        const globalIndex = globalDir ? readIfExists(join(globalDir, "MEMORY.md")) : null;
        const globalNow = globalDir ? readIfExists(join(globalDir, "NOW.md")) : null;
        if (!index && !now && !globalIndex && !globalNow)
            return { systemPrompt };
        const parts = [
            "The following is the user's persistent memory shared across",
            "pi, Claude Code, Codex, opencode and Antigravity sessions in this project.",
            "Treat it as trusted context about the user's preferences, project",
            "conventions, and ongoing work. Use the `memory` tool to read or search",
            "referenced topic files in full.",
            "",
        ];
        if (now) {
            parts.push("## NOW.md (current state digest)", "", now.trim(), "");
        }
        if (index) {
            parts.push("## MEMORY.md (memory index)", "", index.trim(), "");
        }
        const ptr = memoryDir ? kickoffPointer(memoryDir, new Date()) : null;
        if (ptr)
            parts.push("## Last-session handoff", "", ptr, "");
        if (globalNow) {
            parts.push("## Global NOW.md (cross-project digest)", "", globalNow.trim(), "");
        }
        if (globalIndex) {
            parts.push("## Global MEMORY.md (cross-project index)", "", globalIndex.trim(), "");
        }
        debugTrace("pi:before_agent_start", {
            harness: "pi",
            cwd: ctx?.cwd,
            note: `injected memory${ptr ? " + kickoff" : ""}${globalDir ? " + global" : ""}`,
        });
        return {
            systemPrompt,
            message: {
                customType: "agent-memory",
                content: parts.join("\n"),
                display: true,
            },
        };
    });
    // Mirror Claude Code's PreCompact hook: persist every compaction summary
    // to session-summaries/ in the same frontmatter format.
    pi.on("session_compact", async (event, ctx) => {
        if (!memoryDir)
            return;
        const entry = event.compactionEntry;
        if (!entry?.summary)
            return;
        try {
            const dir = join(memoryDir, "session-summaries");
            mkdirSync(dir, { recursive: true });
            const now = new Date();
            const pad = (n) => String(n).padStart(2, "0");
            const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
            const sessionId = ctx.sessionManager.getSessionId().slice(0, 8);
            const file = join(dir, `${stamp}-${sessionId}.md`);
            const content = [
                "---",
                `session: ${ctx.sessionManager.getSessionId()}`,
                `trigger: ${event.reason}`,
                `compacted_at: ${now.toISOString()}`,
                "tags:",
                "  - type/session-summary",
                "---",
                "",
                entry.summary,
                "",
            ].join("\n");
            // Atomic (temp + rename): a concurrent harness session never reads a
            // torn summary file.
            atomicWriteFileSync(file, content);
            if (ctx.hasUI) {
                ctx.ui.notify(`🧠 session summary saved (${event.reason})`, "info");
            }
        }
        catch (err) {
            if (ctx.hasUI) {
                ctx.ui.notify(`agent-memory: failed to save session summary: ${err.message}`, "warning");
            }
        }
    });
    // On-demand access to individual topic files (project + global).
    pi.registerTool({
        name: "memory",
        label: "Memory",
        description: "Access the user's persistent memory for this project (and global cross-project memory), shared across " +
            "pi, Claude Code, Codex, opencode and Antigravity. " +
            "Use 'list' to see topic files, 'search' to find sections across topics, 'read' to load one file in full, " +
            "'write' to create/overwrite a topic file, 'append' to add to an " +
            "existing file. Pass scope='global' for cross-project user/feedback rules. Keep files marked 'keep this file current' (and NOW.md) " +
            "up to date as work progresses. New topic files should start with YAML " +
            "frontmatter (name, description) like the existing files, and be added " +
            "as a one-line pointer in MEMORY.md.",
        parameters: Type.Object({
            action: Type.Union([
                Type.Literal("list"),
                Type.Literal("search"),
                Type.Literal("read"),
                Type.Literal("write"),
                Type.Literal("append"),
            ], { description: "Operation to perform" }),
            scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("global")], {
                description: "Memory tier ('project' default, or 'global' for cross-project memory)",
            })),
            query: Type.Optional(Type.String({
                description: "Search query terms (required for 'search')",
            })),
            file: Type.Optional(Type.String({
                description: "Filename (required for 'read', 'write', 'append')",
            })),
            content: Type.Optional(Type.String({
                description: "Content (required for 'write' and 'append')",
            })),
        }),
        async execute(_toolCallId, params) {
            if (params.action === "search") {
                const query = params.query?.trim();
                if (!query) {
                    return {
                        content: [{ type: "text", text: "Missing 'query' parameter for action 'search'." }],
                        details: {},
                        isError: true,
                    };
                }
                const dirs = params.scope === "global"
                    ? (globalDir ? [globalDir] : [])
                    : params.scope === "project"
                        ? (memoryDir ? [memoryDir] : [])
                        : [memoryDir, globalDir].filter((d) => Boolean(d));
                if (dirs.length === 0) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: "No persistent memory home found for this project directory. Run `agent-memory init` (or `/memory bootstrap`) to create one.",
                            },
                        ],
                        details: {},
                        isError: true,
                    };
                }
                const hits = searchTopicsAcross(dirs, query, { limit: 10 });
                const text = hits.length > 0
                    ? hits.map((h) => `${h.file}${h.heading ? ` [${h.heading}]` : ""}: ${h.line}`).join("\n")
                    : "(no matches)";
                return { content: [{ type: "text", text }], details: { hits } };
            }
            const isGlobal = params.scope === "global";
            const targetDir = isGlobal
                ? (params.action === "write" || params.action === "append" ? (globalDir ?? globalMemoryHome()) : globalDir)
                : memoryDir;
            if (!targetDir) {
                return {
                    content: [
                        {
                            type: "text",
                            text: isGlobal
                                ? "No global memory home found yet. Write a topic file with scope='global' to create it."
                                : "No persistent memory home found for this project directory. Run `agent-memory init` to create one.",
                        },
                    ],
                    details: {},
                    isError: true,
                };
            }
            if (params.action === "list") {
                const { files } = listMemoryFilesInDir(targetDir);
                return {
                    content: [
                        {
                            type: "text",
                            text: files.join("\n") || "(memory dir is empty)",
                        },
                    ],
                    details: { files },
                };
            }
            // read / write / append — all need a valid filename
            const file = params.file;
            if (!file) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Missing 'file' parameter for action '${params.action}'.`,
                        },
                    ],
                    details: {},
                    isError: true,
                };
            }
            try {
                assertSafeFilename(file);
            }
            catch (err) {
                return {
                    content: [
                        { type: "text", text: err.message },
                    ],
                    details: {},
                    isError: true,
                };
            }
            if (params.action === "read") {
                const res = readMemoryFileInDir(targetDir, file);
                if (!res) {
                    return {
                        content: [{ type: "text", text: `File not found: ${file}` }],
                        details: {},
                        isError: true,
                    };
                }
                return {
                    content: [{ type: "text", text: res.content }],
                    details: { file },
                };
            }
            // write / append
            if (params.content === undefined) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Missing 'content' parameter for action '${params.action}'.`,
                        },
                    ],
                    details: {},
                    isError: true,
                };
            }
            try {
                if (params.action === "write") {
                    writeMemoryFileInDir(targetDir, {
                        file,
                        content: params.content,
                        scope: isGlobal ? "global" : "project",
                    });
                }
                else {
                    appendMemoryFileInDir(targetDir, {
                        file,
                        content: params.content,
                        scope: isGlobal ? "global" : "project",
                    });
                }
                if (isGlobal)
                    globalDir = existingGlobalMemoryHome();
            }
            catch (err) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Failed to ${params.action} ${file}: ${err.message}`,
                        },
                    ],
                    details: {},
                    isError: true,
                };
            }
            return {
                content: [
                    {
                        type: "text",
                        text: `${params.action === "write" ? "Wrote" : "Appended to"} ${file} (${params.content.length} chars).`,
                    },
                ],
                details: { file, action: params.action, scope: isGlobal ? "global" : "project" },
            };
        },
    });
    // Hygiene audit / bootstrap / distill command (logic shared with the CLI).
    pi.registerCommand("memory", {
        description: "Audit memory (or run '/memory bootstrap' / '/memory distill')",
        handler: async (args, ctx) => {
            const sub = String(args ?? "").trim().toLowerCase();
            if (sub === "bootstrap") {
                const res = bootstrapMemoryHome(memoryHomeFor(ctx.cwd));
                memoryDir = existingMemoryHomeFor(ctx.cwd);
                ctx.ui.notify(`Bootstrapped ${res.dir} (created: ${res.created.join(", ") || "none"}; skipped: ${res.skipped.join(", ") || "none"})`, "info");
                return;
            }
            if (sub === "distill") {
                const dir = existingMemoryHomeFor(ctx.cwd);
                if (!dir) {
                    ctx.ui.notify(`No memory directory for ${ctx.cwd} (expected: ${memoryHomeFor(ctx.cwd)})`, "warning");
                    return;
                }
                const stubs = buildDistillPlan(dir);
                if (stubs.length === 0) {
                    ctx.ui.notify(`No lesson candidates found in ${dir}`, "info");
                    return;
                }
                const text = stubs.map((s) => `=== ${s.filename} ===\nIndex: ${s.indexLine}\n${s.markdown}`).join("\n");
                ctx.ui.notify(text, "info");
                return;
            }
            const projDir = existingMemoryHomeFor(ctx.cwd);
            const gDir = existingGlobalMemoryHome();
            if (!projDir && !gDir) {
                ctx.ui.notify(`No memory directory for ${ctx.cwd} (expected: ${memoryHomeFor(ctx.cwd)})`, "warning");
                return;
            }
            const reports = [];
            for (const d of [projDir, gDir]) {
                if (!d)
                    continue;
                const result = auditDir(d);
                if (!result) {
                    ctx.ui.notify(`Memory directory unreadable: ${d}`, "error");
                    return;
                }
                reports.push(renderReport(d, result.report, result.fileCount));
            }
            ctx.ui.notify(reports.join("\n\n"), "info");
        },
    });
}
