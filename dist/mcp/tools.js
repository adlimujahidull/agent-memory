import { resolve } from "node:path";
import { auditDir, renderReport } from "../core/audit.js";
import { bootstrapMemoryHome } from "../core/bootstrap.js";
import { buildDistillPlan } from "../core/distill.js";
import { existingGlobalMemoryHome, globalMemoryHome } from "../core/paths.js";
import { searchTopicsAcross } from "../core/search.js";
import { listMemoryFiles, readMemoryContext, readMemoryFile, writeMemoryFile, } from "../core/store.js";
const CWD_PROP = {
    type: "string",
    description: "Absolute path to the active project directory (strongly recommended when the MCP server runs globally).",
};
export const MCP_TOOLS = [
    {
        name: "memory_context",
        description: "Read the session-start persistent memory context (NOW.md, MEMORY.md, recent handoff kickoff pointer, and global digest) for a project.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                scope: {
                    type: "string",
                    enum: ["both", "project", "global"],
                    description: "Which memory tier(s) to load (default: 'both').",
                },
                max_chars: {
                    type: "integer",
                    description: "Optional strict character budget for rendered context (default: AGENT_MEMORY_MAX_CHARS or 8000).",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "memory_read",
        description: "List all markdown files in the memory home (when 'file' is omitted) or read a specific memory file in full.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                file: {
                    type: "string",
                    description: "Bare .md filename to read (e.g. 'NOW.md', 'MEMORY.md', or 'build-notes.md'). Omit to list files.",
                },
                scope: {
                    type: "string",
                    enum: ["project", "global"],
                    description: "Memory tier ('project' default, or 'global' for cross-project user/feedback memory).",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "memory_write",
        description: "Write or update a memory file atomically with file locking. Auto-bootstraps a missing project memory home, auto-stamps metadata.modified to today's ISO date, and optionally upserts the topic's pointer line in MEMORY.md.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                file: {
                    type: "string",
                    description: "Bare .md filename (kebab-case, e.g. 'auth-gotchas.md' or 'NOW.md').",
                },
                content: {
                    type: "string",
                    description: "Full markdown content to write (include YAML frontmatter for topic files).",
                },
                scope: {
                    type: "string",
                    enum: ["project", "global"],
                    description: "Memory tier ('project' default, or 'global' for cross-project user/feedback rules).",
                },
                index_line: {
                    type: "string",
                    description: "Optional MEMORY.md index line to insert or update in place, e.g. '- [Title](file.md) — hook. Read when: ...'.",
                },
                touch_modified: {
                    type: "boolean",
                    description: "Auto-update frontmatter metadata.modified to today's ISO date (default: true).",
                },
            },
            required: ["file", "content"],
            additionalProperties: false,
        },
    },
    {
        name: "memory_search",
        description: "Section-aware multi-term AND search across project and global memory topic files, ranked by heading matches and term density.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                query: {
                    type: "string",
                    description: "Space-separated search terms (all terms must match within a section).",
                },
                scope: {
                    type: "string",
                    enum: ["both", "project", "global"],
                    description: "Which memory tier(s) to search (default: 'both').",
                },
                limit: {
                    type: "integer",
                    minimum: 1,
                    maximum: 50,
                    description: "Maximum number of hits to return (default: 10).",
                },
            },
            required: ["query"],
            additionalProperties: false,
        },
    },
    {
        name: "memory_maintain",
        description: "Run memory maintenance: 'audit' checks frontmatter/staleness/MEMORY.md index health, 'distill' finds recurring failure lessons from scratchpads, 'bootstrap' initializes MEMORY.md and NOW.md.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                action: {
                    type: "string",
                    enum: ["audit", "distill", "bootstrap"],
                    description: "Maintenance operation to perform.",
                },
                scope: {
                    type: "string",
                    enum: ["project", "global"],
                    description: "Optional tier filter ('project' or 'global').",
                },
            },
            required: ["action"],
            additionalProperties: false,
        },
    },
];
function textResult(text, isError = false) {
    return isError
        ? { content: [{ type: "text", text }], isError: true }
        : { content: [{ type: "text", text }] };
}
function resolveCwd(args, defaultCwd) {
    return typeof args.cwd === "string" && args.cwd.trim() ? resolve(args.cwd.trim()) : defaultCwd;
}
function parseScope(val) {
    return val === "global" ? "global" : "project";
}
function parseBothScope(val) {
    if (val === "project" || val === "global")
        return val;
    return "both";
}
export function handleToolCall(name, rawArgs, ctx) {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? rawArgs
        : {};
    const cwd = resolveCwd(args, ctx.defaultCwd);
    try {
        switch (name) {
            case "memory_context": {
                const scope = parseBothScope(args.scope);
                const maxChars = typeof args.max_chars === "number" ? args.max_chars : undefined;
                const res = readMemoryContext(cwd, { scope, maxChars, resolver: ctx.resolver });
                return textResult(res.rendered);
            }
            case "memory_read": {
                const scope = parseScope(args.scope);
                const file = typeof args.file === "string" ? args.file.trim() : "";
                if (!file) {
                    const listed = listMemoryFiles(cwd, scope, { resolver: ctx.resolver });
                    if (!listed) {
                        return textResult(`No ${scope} memory home found for ${cwd}.`, true);
                    }
                    return textResult(listed.files.length > 0
                        ? `Files in ${listed.dir}:\n${listed.files.join("\n")}`
                        : `(${listed.dir} is empty)`);
                }
                const read = readMemoryFile(cwd, file, scope, { resolver: ctx.resolver });
                if (!read) {
                    return textResult(`File not found in ${scope} memory: ${file}`, true);
                }
                return textResult(read.content);
            }
            case "memory_write": {
                const file = typeof args.file === "string" ? args.file : "";
                const content = typeof args.content === "string" ? args.content : undefined;
                if (!file)
                    return textResult("Missing required parameter 'file'.", true);
                if (content === undefined)
                    return textResult("Missing required parameter 'content'.", true);
                const scope = parseScope(args.scope);
                const indexLine = typeof args.index_line === "string" ? args.index_line : undefined;
                const touchModified = typeof args.touch_modified === "boolean" ? args.touch_modified : true;
                const res = writeMemoryFile(cwd, {
                    file,
                    content,
                    scope,
                    indexLine,
                    touchModified,
                    resolver: ctx.resolver,
                });
                const lines = [
                    `Wrote ${res.file} (${res.bytes} bytes) in ${res.dir} [scope=${res.scope}].`,
                ];
                if (res.bootstrapped)
                    lines.push("Bootstrapped new project memory home (MEMORY.md, NOW.md).");
                if (res.modifiedDate)
                    lines.push(`metadata.modified: ${res.modifiedDate}`);
                if (res.indexUpdated)
                    lines.push("Updated MEMORY.md index.");
                for (const w of res.warnings)
                    lines.push(`Warning: ${w}`);
                return textResult(lines.join("\n"));
            }
            case "memory_search": {
                const query = typeof args.query === "string" ? args.query.trim() : "";
                if (!query)
                    return textResult("Missing required parameter 'query'.", true);
                const scope = parseBothScope(args.scope);
                const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
                    ? Math.min(50, Math.max(1, Math.floor(args.limit)))
                    : 10;
                const projDir = scope === "global" ? null : ctx.resolver.existingMemoryHomeFor(cwd);
                const globDir = scope === "project" ? null : existingGlobalMemoryHome();
                const dirs = [projDir, globDir].filter((d) => Boolean(d));
                if (dirs.length === 0) {
                    return textResult(`No memory home found for ${cwd}.`, true);
                }
                const hits = searchTopicsAcross(dirs, query, { limit });
                if (hits.length === 0)
                    return textResult("(no matches)");
                const formatted = hits
                    .map((h) => `${h.file}${h.heading ? ` [${h.heading}]` : ""}: ${h.line}`)
                    .join("\n");
                return textResult(formatted);
            }
            case "memory_maintain": {
                const action = typeof args.action === "string" ? args.action : "";
                const explicitScope = args.scope === "project" || args.scope === "global" ? args.scope : undefined;
                if (action === "bootstrap") {
                    const target = explicitScope === "global"
                        ? globalMemoryHome()
                        : ctx.resolver.memoryHomeFor(cwd);
                    const res = bootstrapMemoryHome(target);
                    return textResult(`Memory home: ${res.dir}\nCreated: ${res.created.join(", ") || "none"}\nSkipped: ${res.skipped.join(", ") || "none"}`);
                }
                if (action === "distill") {
                    const dir = explicitScope === "global"
                        ? existingGlobalMemoryHome()
                        : ctx.resolver.existingMemoryHomeFor(cwd);
                    if (!dir)
                        return textResult(`No ${explicitScope ?? "project"} memory home found for ${cwd}.`, true);
                    const stubs = buildDistillPlan(dir);
                    if (stubs.length === 0)
                        return textResult(`No lesson candidates found in ${dir}.`);
                    const rendered = stubs
                        .map((s) => `=== ${s.filename} ===\nIndex: ${s.indexLine}\n${s.markdown}`)
                        .join("\n");
                    return textResult(rendered);
                }
                if (action === "audit") {
                    const projDir = explicitScope === "global" ? null : ctx.resolver.existingMemoryHomeFor(cwd);
                    const globDir = explicitScope === "project" ? null : existingGlobalMemoryHome();
                    const dirs = [projDir, globDir].filter((d) => Boolean(d));
                    if (dirs.length === 0) {
                        return textResult(`No memory home found for ${cwd}.`, true);
                    }
                    const reports = [];
                    for (const d of dirs) {
                        const res = auditDir(d);
                        if (!res)
                            return textResult(`Cannot read memory directory: ${d}`, true);
                        reports.push(renderReport(d, res.report, res.fileCount));
                    }
                    return textResult(reports.join("\n\n"));
                }
                return textResult(`Unknown maintenance action '${action}'. Expected 'audit', 'distill', or 'bootstrap'.`, true);
            }
            default:
                return textResult(`Unknown tool: ${name}`, true);
        }
    }
    catch (err) {
        return textResult(err.message, true);
    }
}
