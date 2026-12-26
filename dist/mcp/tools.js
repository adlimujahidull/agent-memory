import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ageDays, auditDir, inactiveTopics, parseModified, parseType, renderReport, staleThreshold, } from "../core/audit.js";
import { bootstrapMemoryHome } from "../core/bootstrap.js";
import { normalizeSignature, redact } from "../core/classify.js";
import { buildDistillPlan, consolidateLessons } from "../core/distill.js";
import { existingGlobalMemoryHome, globalMemoryHome } from "../core/paths.js";
import { findRecallAcross } from "../core/recall.js";
import { searchTopicsAcross } from "../core/search.js";
import { appendMemoryFile, assertSafeFilename, deleteMemoryFile, listMemoryFilesInDir, listSubdirFiles, readMemoryContext, readMemoryFile, resolveMemoryDir, writeMemoryFile, } from "../core/store.js";
const CWD_PROP = {
    type: "string",
    description: "Absolute path to the active project directory (strongly recommended when the MCP server runs globally).",
};
const VALID_TOPIC_TYPES = new Set(["project", "reference", "feedback", "user"]);
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const DESCRIPTION_RE = /^[ \t]*description:[ \t]*(.+?)\s*$/m;
export const MCP_TOOLS = [
    {
        name: "memory_context",
        description: "Read the session-start persistent memory context (NOW.md, MEMORY.md, recent handoff kickoff pointer, and global digest) for a project.",
        annotations: {
            title: "Read Memory Context",
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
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
        description: "List memory files with metadata/status (when 'file' is omitted) or read a specific memory file, handoff ('handoffs/<file>.md'), or scratchpad ('scratchpad/<file>.md') in full.",
        annotations: {
            title: "Read or List Memory",
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                file: {
                    type: "string",
                    description: "Bare .md filename (e.g. 'NOW.md', 'build-notes.md'), 'handoffs/<file>.md', or 'scratchpad/<file>.md'. Omit to list files.",
                },
                scope: {
                    type: "string",
                    enum: ["project", "global"],
                    description: "Memory tier ('project' default, or 'global' for cross-project user/feedback memory).",
                },
                section: {
                    type: "string",
                    enum: ["topics", "handoffs", "scratchpad", "all"],
                    description: "Which section(s) to list when 'file' is omitted (default: 'all').",
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: "memory_write",
        description: "Write or append to a memory file atomically with file locking. Auto-bootstraps a missing project memory home, auto-generates YAML frontmatter & MEMORY.md index line for new topic files lacking frontmatter, and auto-stamps metadata.modified.",
        annotations: {
            title: "Write Memory File",
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        },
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
                    description: "Markdown content to write or append. For topic files without frontmatter, YAML frontmatter is auto-generated.",
                },
                scope: {
                    type: "string",
                    enum: ["project", "global"],
                    description: "Memory tier ('project' default, or 'global' for cross-project user/feedback rules).",
                },
                mode: {
                    type: "string",
                    enum: ["write", "append"],
                    description: "Write mode: 'write' (default, replace file) or 'append' (append to file atomically).",
                },
                type: {
                    type: "string",
                    enum: ["project", "reference", "feedback", "user"],
                    description: "Memory type for auto-generated YAML frontmatter when writing a topic file without frontmatter.",
                },
                description: {
                    type: "string",
                    description: "One-line summary for auto-generated YAML frontmatter and default MEMORY.md index line.",
                },
                valid_until: {
                    type: "string",
                    description: "Optional ISO expiry date (YYYY-MM-DD) for auto-generated YAML frontmatter.",
                },
                supersedes: {
                    type: "array",
                    items: { type: "string" },
                    description: "Optional list of superseded topic filenames (e.g. ['old-topic.md']) for auto-generated frontmatter.",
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
        description: "Section-aware multi-term AND search across project and global memory topic files, ranked by BM25-lite + heading bonus + recency boost (skipping expired/superseded topics by default), or error-signature recall ('mode: recall') to find known fixes.",
        annotations: {
            title: "Search or Recall Memory",
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                query: {
                    type: "string",
                    description: "Space-separated search terms (mode='search') or raw error output/message to match against known fixes (mode='recall').",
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
                include_inactive: {
                    type: "boolean",
                    description: "Include expired (valid_until) and superseded topics in search results (default: false).",
                },
                mode: {
                    type: "string",
                    enum: ["search", "recall"],
                    description: "Retrieval mode: 'search' (default, BM25-lite topic search) or 'recall' (normalize/redact error output and find known fixes).",
                },
            },
            required: ["query"],
            additionalProperties: false,
        },
    },
    {
        name: "memory_maintain",
        description: "Run memory maintenance: 'audit' checks frontmatter/staleness/MEMORY.md health, 'distill' proposes recurring failure lessons, 'consolidate' merges resolved lessons into lessons-learned.md, 'bootstrap' initializes MEMORY.md and NOW.md, 'delete' removes a topic file and its index entry.",
        annotations: {
            title: "Maintain Memory Home",
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false,
        },
        inputSchema: {
            type: "object",
            properties: {
                cwd: CWD_PROP,
                action: {
                    type: "string",
                    enum: ["audit", "distill", "consolidate", "bootstrap", "delete"],
                    description: "Maintenance operation to perform.",
                },
                scope: {
                    type: "string",
                    enum: ["project", "global"],
                    description: "Optional tier filter ('project' or 'global').",
                },
                file: {
                    type: "string",
                    description: "Bare .md topic filename to delete (required when action='delete'; MEMORY.md and NOW.md cannot be deleted).",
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
function parseDescription(content) {
    const fm = content.match(FRONTMATTER_RE)?.[1];
    if (!fm)
        return null;
    const m = fm.match(DESCRIPTION_RE);
    if (!m)
        return null;
    const raw = m[1].trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
        return raw.slice(1, -1);
    }
    return raw || null;
}
function listRichDirect(dir, today) {
    const { files } = listMemoryFilesInDir(dir);
    const contents = {};
    for (const name of files) {
        try {
            contents[name] = readFileSync(join(dir, name), "utf-8");
        }
        catch {
            contents[name] = "";
        }
    }
    const inactive = inactiveTopics(contents, today);
    return files.map((name) => {
        const content = contents[name] ?? "";
        const type = parseType(content);
        const modified = parseModified(content);
        const description = parseDescription(content);
        const inactiveDetail = inactive.get(name);
        if (inactiveDetail) {
            return {
                name,
                type,
                modified,
                status: inactiveDetail.startsWith("expired") ? "expired" : "superseded",
                statusDetail: inactiveDetail,
                description,
            };
        }
        if (name !== "MEMORY.md") {
            const age = modified ? ageDays(modified, today) : null;
            const threshold = staleThreshold(name, type);
            if (age !== null && age > threshold) {
                return {
                    name,
                    type,
                    modified,
                    status: "stale",
                    statusDetail: `${age}d old (threshold ${threshold}d)`,
                    description,
                };
            }
        }
        return { name, type, modified, status: "active", description };
    });
}
function formatRichEntry(e) {
    if (e.name === "MEMORY.md")
        return `- ${e.name}`;
    const meta = [];
    if (e.type)
        meta.push(e.type);
    if (e.modified)
        meta.push(e.modified);
    meta.push(e.statusDetail ? `${e.status}: ${e.statusDetail}` : e.status);
    const desc = e.description ? ` — ${e.description}` : "";
    return `- ${e.name} [${meta.join(" | ")}]${desc}`;
}
function buildAutoFrontmatter(opts) {
    const stem = opts.file.slice(0, -3);
    const headingMatch = opts.content.match(/^#\s+(.+)$/m);
    const title = headingMatch
        ? headingMatch[1].trim()
        : stem
            .split(/[-_]+/)
            .filter(Boolean)
            .map((w) => w[0].toUpperCase() + w.slice(1))
            .join(" ");
    const desc = (opts.description?.trim() || title).replace(/[\r\n]+/g, " ");
    const topicType = opts.type && VALID_TOPIC_TYPES.has(opts.type)
        ? opts.type
        : (opts.scope === "global" ? "user" : "project");
    const fmLines = [
        "---",
        `name: ${stem}`,
        `description: ${JSON.stringify(desc)}`,
        "tags:",
        `  - type/${topicType}`,
        "metadata:",
        "  node_type: memory",
        `  type: ${topicType}`,
        `  modified: ${opts.today}`,
    ];
    if (opts.validUntil) {
        fmLines.push(`  valid_until: ${opts.validUntil}`);
    }
    if (opts.supersedes && opts.supersedes.length > 0) {
        fmLines.push("  supersedes:");
        for (const target of opts.supersedes) {
            fmLines.push(`    - ${target}`);
        }
    }
    fmLines.push("---", "");
    const body = opts.content.replace(/^\r?\n+/, "");
    return {
        content: `${fmLines.join("\n")}\n${body}`,
        defaultIndexLine: `- [${title}](${opts.file}) — ${desc}.`,
    };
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
                    const dir = resolveMemoryDir(cwd, scope, { create: false, resolver: ctx.resolver });
                    if (!dir) {
                        return textResult(`No ${scope} memory home found for ${cwd}.`, true);
                    }
                    const section = args.section === "topics" || args.section === "handoffs" || args.section === "scratchpad"
                        ? args.section
                        : "all";
                    const today = new Date().toISOString().slice(0, 10);
                    const out = [];
                    if (section === "topics" || section === "all") {
                        const entries = ctx.cache ? ctx.cache.listRich(dir, today) : listRichDirect(dir, today);
                        if (entries.length > 0) {
                            out.push(`Files in ${dir}:\n${entries.map(formatRichEntry).join("\n")}`);
                        }
                        else {
                            out.push(`(${dir} is empty)`);
                        }
                    }
                    if (section === "handoffs" || section === "all") {
                        const handoffs = listSubdirFiles(dir, "handoffs");
                        if (section === "handoffs") {
                            out.push(handoffs.length > 0
                                ? `Handoffs in ${dir} (${handoffs.length}):\n${handoffs.map((h) => `- handoffs/${h}`).join("\n")}`
                                : `No handoffs in ${dir}.`);
                        }
                        else if (handoffs.length > 0) {
                            out.push(`Handoffs (${handoffs.length}):\n${handoffs.map((h) => `- handoffs/${h}`).join("\n")}`);
                        }
                    }
                    if (section === "scratchpad" || section === "all") {
                        const scratchpads = listSubdirFiles(dir, "scratchpad");
                        if (section === "scratchpad") {
                            out.push(scratchpads.length > 0
                                ? `Scratchpad files in ${dir} (${scratchpads.length}):\n${scratchpads.map((s) => `- scratchpad/${s}`).join("\n")}`
                                : `No scratchpad files in ${dir}.`);
                        }
                        else if (scratchpads.length > 0) {
                            out.push(`Scratchpad (${scratchpads.length}):\n${scratchpads.map((s) => `- scratchpad/${s}`).join("\n")}`);
                        }
                    }
                    return textResult(out.join("\n\n"));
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
                const mode = args.mode === "append" ? "append" : "write";
                if (mode === "append") {
                    const res = appendMemoryFile(cwd, {
                        file,
                        content,
                        scope,
                        resolver: ctx.resolver,
                    });
                    ctx.cache?.invalidate(res.dir);
                    const lines = [
                        `Appended to ${res.file} (${res.bytes} bytes total) in ${res.dir} [scope=${res.scope}].`,
                    ];
                    if (res.bootstrapped)
                        lines.push("Bootstrapped new project memory home (MEMORY.md, NOW.md).");
                    if (res.modifiedDate)
                        lines.push(`metadata.modified: ${res.modifiedDate}`);
                    return textResult(lines.join("\n"));
                }
                const safe = assertSafeFilename(file);
                let finalContent = content;
                let indexLine = typeof args.index_line === "string" ? args.index_line : undefined;
                const touchModified = typeof args.touch_modified === "boolean" ? args.touch_modified : true;
                if (safe !== "MEMORY.md" && safe !== "NOW.md" && !/^---\r?\n/.test(content)) {
                    const today = new Date().toISOString().slice(0, 10);
                    const validUntil = typeof args.valid_until === "string" && args.valid_until.trim()
                        ? args.valid_until.trim()
                        : undefined;
                    const supersedes = Array.isArray(args.supersedes)
                        ? args.supersedes
                            .filter((s) => typeof s === "string" && s.trim().length > 0)
                            .map((s) => s.trim())
                        : undefined;
                    const generated = buildAutoFrontmatter({
                        file: safe,
                        content,
                        scope,
                        type: typeof args.type === "string" ? args.type : undefined,
                        description: typeof args.description === "string" ? args.description : undefined,
                        validUntil,
                        supersedes,
                        today,
                    });
                    finalContent = generated.content;
                    if (!indexLine) {
                        indexLine = generated.defaultIndexLine;
                    }
                }
                const res = writeMemoryFile(cwd, {
                    file: safe,
                    content: finalContent,
                    scope,
                    indexLine,
                    touchModified,
                    resolver: ctx.resolver,
                });
                ctx.cache?.invalidate(res.dir);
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
                const mode = args.mode === "recall" ? "recall" : "search";
                const includeInactive = args.include_inactive === true;
                const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
                    ? Math.min(50, Math.max(1, Math.floor(args.limit)))
                    : 10;
                const projDir = scope === "global" ? null : ctx.resolver.existingMemoryHomeFor(cwd);
                const globDir = scope === "project" ? null : existingGlobalMemoryHome();
                const scopedDirs = [];
                if (projDir)
                    scopedDirs.push({ dir: projDir, scope: "project" });
                if (globDir)
                    scopedDirs.push({ dir: globDir, scope: "global" });
                if (scopedDirs.length === 0) {
                    return textResult(`No memory home found for ${cwd}.`, true);
                }
                if (mode === "recall") {
                    const sig = normalizeSignature(redact(query));
                    if (!sig)
                        return textResult("(no recall matches)");
                    const tagged = [];
                    const seen = new Set();
                    for (const { dir, scope: s } of scopedDirs) {
                        for (const h of findRecallAcross([dir], sig, { maxHits: limit })) {
                            const key = `${h.file}\0${h.line}`;
                            if (seen.has(key))
                                continue;
                            seen.add(key);
                            tagged.push({ scope: s, file: h.file, line: h.line });
                            if (tagged.length >= limit)
                                break;
                        }
                        if (tagged.length >= limit)
                            break;
                    }
                    if (tagged.length === 0)
                        return textResult("(no recall matches)");
                    return textResult(tagged.map((h) => `[${h.scope}] ${h.file}: ${h.line}`).join("\n"));
                }
                if (ctx.cache) {
                    const hits = ctx.cache.search(scopedDirs, query, { limit, includeInactive });
                    if (hits.length === 0)
                        return textResult("(no matches)");
                    return textResult(hits.map((h) => `[${h.scope}] ${h.file}${h.heading ? ` [${h.heading}]` : ""}: ${h.line}`).join("\n"));
                }
                const tagged = [];
                const seen = new Set();
                for (const { dir, scope: s } of scopedDirs) {
                    for (const h of searchTopicsAcross([dir], query, { limit, includeInactive })) {
                        const key = `${h.file}\0${h.line}`;
                        if (seen.has(key))
                            continue;
                        seen.add(key);
                        tagged.push({ scope: s, file: h.file, heading: h.heading, line: h.line });
                        if (tagged.length >= limit)
                            break;
                    }
                    if (tagged.length >= limit)
                        break;
                }
                if (tagged.length === 0)
                    return textResult("(no matches)");
                const formatted = tagged
                    .map((h) => `[${h.scope}] ${h.file}${h.heading ? ` [${h.heading}]` : ""}: ${h.line}`)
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
                    ctx.cache?.invalidate(res.dir);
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
                if (action === "consolidate") {
                    const dir = explicitScope === "global"
                        ? existingGlobalMemoryHome()
                        : ctx.resolver.existingMemoryHomeFor(cwd);
                    if (!dir)
                        return textResult(`No ${explicitScope ?? "project"} memory home found for ${cwd}.`, true);
                    const res = consolidateLessons(dir);
                    if (res.added.length > 0) {
                        ctx.cache?.invalidate(dir);
                    }
                    if (res.skippedReason) {
                        return textResult(`No lessons consolidated in ${dir} (${res.skippedReason}).`);
                    }
                    return textResult(`Consolidated ${res.added.length} lesson(s) into ${res.file} (total: ${res.total}, evicted: ${res.evicted}):\n${res.added.map((s) => `- ${s}`).join("\n")}`);
                }
                if (action === "delete") {
                    const file = typeof args.file === "string" ? args.file.trim() : "";
                    if (!file)
                        return textResult("Missing required parameter 'file' for delete action.", true);
                    const targetScope = explicitScope ?? "project";
                    const res = deleteMemoryFile(cwd, file, targetScope, { resolver: ctx.resolver });
                    if (!res.dir) {
                        return textResult(`No ${targetScope} memory home found for ${cwd}.`, true);
                    }
                    if (!res.deleted && !res.indexUpdated) {
                        return textResult(`File not found in ${targetScope} memory: ${res.file}`, true);
                    }
                    ctx.cache?.invalidate(res.dir);
                    const lines = [];
                    if (res.deleted)
                        lines.push(`Deleted ${res.file} from ${res.dir} [scope=${res.scope}].`);
                    if (res.indexUpdated)
                        lines.push("Removed index entry from MEMORY.md.");
                    return textResult(lines.join("\n"));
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
                return textResult(`Unknown maintenance action '${action}'. Expected 'audit', 'distill', 'consolidate', 'bootstrap', or 'delete'.`, true);
            }
            default:
                return textResult(`Unknown tool: ${name}`, true);
        }
    }
    catch (err) {
        return textResult(err.message, true);
    }
}
