import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ageDays, auditDir, inactiveTopics, parseModified, parseType, renderReport, staleThreshold } from "../core/audit.js";
import { bootstrapMemoryHome } from "../core/bootstrap.js";
import { normalizeSignature, redact } from "../core/classify.js";
import { buildDistillPlan, consolidateLessons } from "../core/distill.js";
import { existingGlobalMemoryHome, globalMemoryHome } from "../core/paths.js";
import { findRecallAcross } from "../core/recall.js";
import { searchTopicsAcross } from "../core/search.js";
import { appendMemoryFile, assertSafeFilename, deleteMemoryFile, listMemoryFilesInDir, listSubdirFiles, readMemoryContext, readMemoryFile, resolveMemoryDir, writeMemoryFile } from "../core/store.js";
const VALID_TYPES = new Set(["project", "reference", "feedback", "user"]);
const str = (description, en) => (en ? { type: "string", enum: en, description } : { type: "string", description });
const CWD = str("Absolute path to the active project directory (strongly recommended when running globally).");
const defTool = (name, title, description, [readOnlyHint, destructiveHint, idempotentHint], properties, required) => ({
    name, description,
    annotations: { title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint: false },
    inputSchema: { type: "object", properties: { cwd: CWD, ...properties }, ...(required ? { required } : {}), additionalProperties: false },
});
export const MCP_TOOLS = [
    defTool("memory_context", "Read Memory Context", "Read session-start persistent memory context (NOW.md, MEMORY.md, recent handoff pointer, global digest).", [true, false, true], {
        scope: str("Memory tier(s) to load (default: 'both').", ["both", "project", "global"]),
        max_chars: { type: "integer", description: "Strict character budget (default: AGENT_MEMORY_MAX_CHARS or 8000)." },
    }),
    defTool("memory_read", "Read or List Memory", "List memory files with metadata/status (when 'file' is omitted) or read a memory file, handoff ('handoffs/<file>.md'), or scratchpad ('scratchpad/<file>.md').", [true, false, true], {
        file: str("Bare .md filename, 'handoffs/<file>.md', or 'scratchpad/<file>.md'. Omit to list files."),
        scope: str("Memory tier ('project' default, or 'global').", ["project", "global"]),
        section: str("Section(s) to list when 'file' is omitted (default: 'all').", ["topics", "handoffs", "scratchpad", "all"]),
    }),
    defTool("memory_write", "Write Memory File", "Write or append to a memory file atomically with locking. Auto-bootstraps missing homes, auto-generates YAML frontmatter & MEMORY.md index line, and stamps metadata.modified.", [false, false, false], {
        file: str("Bare .md filename (kebab-case, e.g. 'auth-gotchas.md' or 'NOW.md')."),
        content: str("Markdown content to write or append. Topic files without frontmatter get auto-generated frontmatter."),
        scope: str("Memory tier ('project' default, or 'global').", ["project", "global"]),
        mode: str("Write mode: 'write' (default) or 'append'.", ["write", "append"]),
        type: str("Memory type for auto-generated frontmatter.", ["project", "reference", "feedback", "user"]),
        description: str("One-line summary for auto-generated frontmatter and MEMORY.md index line."),
        valid_until: str("Optional ISO expiry date (YYYY-MM-DD) for auto-generated frontmatter."),
        supersedes: { type: "array", items: { type: "string" }, description: "Optional list of superseded topic filenames." },
        index_line: str("Optional MEMORY.md index line to upsert."),
        touch_modified: { type: "boolean", description: "Auto-update metadata.modified to today's ISO date (default: true)." },
    }, ["file", "content"]),
    defTool("memory_search", "Search or Recall Memory", "BM25-lite + recency search across project and global topics (skipping expired/superseded by default), or error-signature recall ('mode: recall').", [true, false, true], {
        query: str("Search terms (mode='search') or raw error output (mode='recall')."),
        scope: str("Memory tier(s) to search (default: 'both').", ["both", "project", "global"]),
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max hits to return (default: 10)." },
        include_inactive: { type: "boolean", description: "Include expired and superseded topics (default: false)." },
        mode: str("Retrieval mode: 'search' (default) or 'recall'.", ["search", "recall"]),
    }, ["query"]),
    defTool("memory_maintain", "Maintain Memory Home", "Run memory maintenance: 'audit', 'distill', 'consolidate', 'bootstrap', or 'delete'.", [false, true, false], {
        action: str("Maintenance operation to perform.", ["audit", "distill", "consolidate", "bootstrap", "delete"]),
        scope: str("Optional tier filter ('project' or 'global').", ["project", "global"]),
        file: str("Bare .md topic filename to delete (required for action='delete'; MEMORY.md/NOW.md are protected)."),
    }, ["action"]),
];
const ok = (text, isError = false) => (isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] });
const parseScope = (v) => (v === "global" ? "global" : "project");
const parseBothScope = (v) => (v === "project" || v === "global" ? v : "both");
const todayIso = () => new Date().toISOString().slice(0, 10);
function parseDescription(content) {
    const raw = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1].match(/^[ \t]*description:[ \t]*(.+?)\s*$/m)?.[1].trim();
    return raw ? ((/^".*"$|^'.*'$/.test(raw) ? raw.slice(1, -1) : raw) || null) : null;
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
        const content = contents[name] ?? "", type = parseType(content), modified = parseModified(content), description = parseDescription(content);
        const reason = inactive.get(name);
        if (reason)
            return { name, type, modified, status: reason.startsWith("expired") ? "expired" : "superseded", statusDetail: reason, description };
        const age = name !== "MEMORY.md" && modified ? ageDays(modified, today) : null;
        const threshold = staleThreshold(name, type);
        if (age !== null && age > threshold)
            return { name, type, modified, status: "stale", statusDetail: `${age}d old (threshold ${threshold}d)`, description };
        return { name, type, modified, status: "active", description };
    });
}
function formatRichEntry(e) {
    if (e.name === "MEMORY.md")
        return `- ${e.name}`;
    const meta = [e.type, e.modified, e.statusDetail ? `${e.status}: ${e.statusDetail}` : e.status].filter(Boolean);
    return `- ${e.name} [${meta.join(" | ")}]${e.description ? ` — ${e.description}` : ""}`;
}
function buildAutoFrontmatter(opts) {
    const stem = opts.file.slice(0, -3);
    const title = opts.content.match(/^#\s+(.+)$/m)?.[1].trim() || stem.split(/[-_]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
    const desc = (opts.description?.trim() || title).replace(/[\r\n]+/g, " ");
    const t = opts.type && VALID_TYPES.has(opts.type) ? opts.type : (opts.scope === "global" ? "user" : "project");
    const fm = [
        "---", `name: ${stem}`, `description: ${JSON.stringify(desc)}`, "tags:", `  - type/${t}`,
        "metadata:", "  node_type: memory", `  type: ${t}`, `  modified: ${opts.today}`,
        ...(opts.validUntil ? [`  valid_until: ${opts.validUntil}`] : []),
        ...(opts.supersedes?.length ? ["  supersedes:", ...opts.supersedes.map((s) => `    - ${s}`)] : []),
        "---", "",
    ];
    return { content: `${fm.join("\n")}\n${opts.content.replace(/^\r?\n+/, "")}`, defaultIndexLine: `- [${title}](${opts.file}) — ${desc}.` };
}
function formatSubdir(dir, sub, label, standalone) {
    const files = listSubdirFiles(dir, sub);
    if (!files.length)
        return standalone ? `No ${label.toLowerCase()} in ${dir}.` : null;
    return `${standalone ? `${label} in ${dir}` : label} (${files.length}):\n${files.map((f) => `- ${sub}/${f}`).join("\n")}`;
}
function scopedDirsFor(cwd, scope, resolver) {
    const out = [];
    const proj = scope === "global" ? null : resolver.existingMemoryHomeFor(cwd);
    const glob = scope === "project" ? null : existingGlobalMemoryHome();
    if (proj)
        out.push({ dir: proj, scope: "project" });
    if (glob)
        out.push({ dir: glob, scope: "global" });
    return out;
}
function collectHits(dirs, limit, fn, withHeading) {
    const seen = new Set(), hits = [];
    for (const { dir, scope } of dirs) {
        for (const h of fn(dir)) {
            if (hits.length >= limit || seen.has(`${h.file}\0${h.line}`))
                continue;
            seen.add(`${h.file}\0${h.line}`);
            hits.push(`[${scope}] ${h.file}${withHeading && h.heading ? ` [${h.heading}]` : ""}: ${h.line}`);
        }
    }
    return hits;
}
export function handleToolCall(name, rawArgs, ctx) {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? resolve(args.cwd.trim()) : ctx.defaultCwd;
    try {
        switch (name) {
            case "memory_context":
                return ok(readMemoryContext(cwd, { scope: parseBothScope(args.scope), maxChars: typeof args.max_chars === "number" ? args.max_chars : undefined, resolver: ctx.resolver }).rendered);
            case "memory_read": {
                const scope = parseScope(args.scope), file = typeof args.file === "string" ? args.file.trim() : "";
                if (file) {
                    const read = readMemoryFile(cwd, file, scope, { resolver: ctx.resolver });
                    return read ? ok(read.content) : ok(`File not found in ${scope} memory: ${file}`, true);
                }
                const dir = resolveMemoryDir(cwd, scope, { create: false, resolver: ctx.resolver });
                if (!dir)
                    return ok(`No ${scope} memory home found for ${cwd}.`, true);
                const sec = args.section === "topics" || args.section === "handoffs" || args.section === "scratchpad" ? args.section : "all";
                const out = [];
                if (sec === "topics" || sec === "all") {
                    const entries = ctx.cache ? ctx.cache.listRich(dir, todayIso()) : listRichDirect(dir, todayIso());
                    out.push(entries.length ? `Files in ${dir}:\n${entries.map(formatRichEntry).join("\n")}` : `(${dir} is empty)`);
                }
                for (const [sub, label] of [["handoffs", "Handoffs"], ["scratchpad", sec === "scratchpad" ? "Scratchpad files" : "Scratchpad"]]) {
                    if (sec !== sub && sec !== "all")
                        continue;
                    const block = formatSubdir(dir, sub, label, sec === sub);
                    if (block)
                        out.push(block);
                }
                return ok(out.join("\n\n"));
            }
            case "memory_write": {
                const file = typeof args.file === "string" ? args.file : "", content = typeof args.content === "string" ? args.content : undefined;
                if (!file)
                    return ok("Missing required parameter 'file'.", true);
                if (content === undefined)
                    return ok("Missing required parameter 'content'.", true);
                const scope = parseScope(args.scope);
                if (args.mode === "append") {
                    const res = appendMemoryFile(cwd, { file, content, scope, resolver: ctx.resolver });
                    ctx.cache?.invalidate(res.dir);
                    return ok([
                        `Appended to ${res.file} (${res.bytes} bytes total) in ${res.dir} [scope=${res.scope}].`,
                        ...(res.bootstrapped ? ["Bootstrapped new project memory home (MEMORY.md, NOW.md)."] : []),
                        ...(res.modifiedDate ? [`metadata.modified: ${res.modifiedDate}`] : []),
                    ].join("\n"));
                }
                const safe = assertSafeFilename(file);
                let finalContent = content, indexLine = typeof args.index_line === "string" ? args.index_line : undefined;
                if (safe !== "MEMORY.md" && safe !== "NOW.md" && !/^---\r?\n/.test(content)) {
                    const gen = buildAutoFrontmatter({
                        file: safe, content, scope, today: todayIso(),
                        type: typeof args.type === "string" ? args.type : undefined,
                        description: typeof args.description === "string" ? args.description : undefined,
                        validUntil: typeof args.valid_until === "string" && args.valid_until.trim() ? args.valid_until.trim() : undefined,
                        supersedes: Array.isArray(args.supersedes) ? args.supersedes.filter((s) => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()) : undefined,
                    });
                    finalContent = gen.content;
                    indexLine ??= gen.defaultIndexLine;
                }
                const res = writeMemoryFile(cwd, { file: safe, content: finalContent, scope, indexLine, touchModified: typeof args.touch_modified === "boolean" ? args.touch_modified : true, resolver: ctx.resolver });
                ctx.cache?.invalidate(res.dir);
                return ok([
                    `Wrote ${res.file} (${res.bytes} bytes) in ${res.dir} [scope=${res.scope}].`,
                    ...(res.bootstrapped ? ["Bootstrapped new project memory home (MEMORY.md, NOW.md)."] : []),
                    ...(res.modifiedDate ? [`metadata.modified: ${res.modifiedDate}`] : []),
                    ...(res.indexUpdated ? ["Updated MEMORY.md index."] : []),
                    ...res.warnings.map((w) => `Warning: ${w}`),
                ].join("\n"));
            }
            case "memory_search": {
                const query = typeof args.query === "string" ? args.query.trim() : "";
                if (!query)
                    return ok("Missing required parameter 'query'.", true);
                const dirs = scopedDirsFor(cwd, parseBothScope(args.scope), ctx.resolver);
                if (!dirs.length)
                    return ok(`No memory home found for ${cwd}.`, true);
                const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(50, Math.max(1, Math.floor(args.limit))) : 10;
                const includeInactive = args.include_inactive === true;
                if (args.mode === "recall") {
                    const sig = normalizeSignature(redact(query));
                    const hits = sig ? collectHits(dirs, limit, (d) => findRecallAcross([d], sig, { maxHits: limit }), false) : [];
                    return ok(hits.length ? hits.join("\n") : "(no recall matches)");
                }
                if (ctx.cache) {
                    const hits = ctx.cache.search(dirs, query, { limit, includeInactive });
                    return ok(hits.length ? hits.map((h) => `[${h.scope}] ${h.file}${h.heading ? ` [${h.heading}]` : ""}: ${h.line}`).join("\n") : "(no matches)");
                }
                const hits = collectHits(dirs, limit, (d) => searchTopicsAcross([d], query, { limit, includeInactive }), true);
                return ok(hits.length ? hits.join("\n") : "(no matches)");
            }
            case "memory_maintain": {
                const action = typeof args.action === "string" ? args.action : "";
                const explicitScope = args.scope === "project" || args.scope === "global" ? args.scope : undefined;
                const existingDir = () => (explicitScope === "global" ? existingGlobalMemoryHome() : ctx.resolver.existingMemoryHomeFor(cwd));
                if (action === "bootstrap") {
                    const res = bootstrapMemoryHome(explicitScope === "global" ? globalMemoryHome() : ctx.resolver.memoryHomeFor(cwd));
                    ctx.cache?.invalidate(res.dir);
                    return ok(`Memory home: ${res.dir}\nCreated: ${res.created.join(", ") || "none"}\nSkipped: ${res.skipped.join(", ") || "none"}`);
                }
                if (action === "distill") {
                    const dir = existingDir();
                    if (!dir)
                        return ok(`No ${explicitScope ?? "project"} memory home found for ${cwd}.`, true);
                    const stubs = buildDistillPlan(dir);
                    return ok(stubs.length ? stubs.map((s) => `=== ${s.filename} ===\nIndex: ${s.indexLine}\n${s.markdown}`).join("\n") : `No lesson candidates found in ${dir}.`);
                }
                if (action === "consolidate") {
                    const dir = existingDir();
                    if (!dir)
                        return ok(`No ${explicitScope ?? "project"} memory home found for ${cwd}.`, true);
                    const res = consolidateLessons(dir);
                    if (res.added.length)
                        ctx.cache?.invalidate(dir);
                    return ok(res.skippedReason ? `No lessons consolidated in ${dir} (${res.skippedReason}).`
                        : `Consolidated ${res.added.length} lesson(s) into ${res.file} (total: ${res.total}, evicted: ${res.evicted}):\n${res.added.map((s) => `- ${s}`).join("\n")}`);
                }
                if (action === "delete") {
                    const file = typeof args.file === "string" ? args.file.trim() : "";
                    if (!file)
                        return ok("Missing required parameter 'file' for delete action.", true);
                    const targetScope = explicitScope ?? "project";
                    const res = deleteMemoryFile(cwd, file, targetScope, { resolver: ctx.resolver });
                    if (!res.dir)
                        return ok(`No ${targetScope} memory home found for ${cwd}.`, true);
                    if (!res.deleted && !res.indexUpdated)
                        return ok(`File not found in ${targetScope} memory: ${res.file}`, true);
                    ctx.cache?.invalidate(res.dir);
                    return ok([...(res.deleted ? [`Deleted ${res.file} from ${res.dir} [scope=${res.scope}].`] : []), ...(res.indexUpdated ? ["Removed index entry from MEMORY.md."] : [])].join("\n"));
                }
                if (action === "audit") {
                    const dirs = scopedDirsFor(cwd, explicitScope ?? "both", ctx.resolver).map((d) => d.dir);
                    if (!dirs.length)
                        return ok(`No memory home found for ${cwd}.`, true);
                    const reports = [];
                    for (const d of dirs) {
                        const res = auditDir(d);
                        if (!res)
                            return ok(`Cannot read memory directory: ${d}`, true);
                        reports.push(renderReport(d, res.report, res.fileCount));
                    }
                    return ok(reports.join("\n\n"));
                }
                return ok(`Unknown maintenance action '${action}'. Expected 'audit', 'distill', 'consolidate', 'bootstrap', or 'delete'.`, true);
            }
            default: return ok(`Unknown tool: ${name}`, true);
        }
    }
    catch (err) {
        return ok(err.message, true);
    }
}
