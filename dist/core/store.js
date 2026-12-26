import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseModified } from "./audit.js";
import { bootstrapMemoryHome } from "./bootstrap.js";
import { atomicWriteFileSync, withFileLock } from "./fsutil.js";
import { kickoffPointer } from "./handoff.js";
import { existingGlobalMemoryHome, existingMemoryHomeFor, globalMemoryHome, memoryHomeFor, } from "./paths.js";
import { topicFiles } from "./recall.js";
const DEFAULT_RESOLVER = {
    existingMemoryHomeFor,
    memoryHomeFor,
};
const FRONTMATTER_BLOCK_RE = /^(---\r?\n)([\s\S]*?)(\r?\n---)/;
const MODIFIED_LINE_RE = /^([ \t]*modified:[ \t]*).*$/m;
const METADATA_HEADER_RE = /^([ \t]*)metadata:[ \t]*$/m;
function readIfExists(path) {
    try {
        return readFileSync(path, "utf-8");
    }
    catch {
        return null;
    }
}
/** Validate a bare `.md` filename inside a memory directory (no path traversal). */
export function assertSafeFilename(file) {
    if (typeof file !== "string" || file.length === 0 || file.trim() !== file) {
        throw new Error("Invalid filename: must be a non-empty .md filename.");
    }
    if (file.includes("/") || file.includes("\\") || file.includes("..") || file.includes("\0")) {
        throw new Error("Invalid filename (no paths allowed).");
    }
    if (!file.endsWith(".md") || file === ".md") {
        throw new Error("Invalid filename: must end with .md.");
    }
    return file;
}
/** Resolve the target memory directory for a given scope. */
export function resolveMemoryDir(cwd, scope = "project", opts) {
    const resolver = opts?.resolver ?? DEFAULT_RESOLVER;
    if (scope === "global") {
        return opts?.create ? (existingGlobalMemoryHome() ?? globalMemoryHome()) : existingGlobalMemoryHome();
    }
    return opts?.create ? (resolver.existingMemoryHomeFor(cwd) ?? resolver.memoryHomeFor(cwd)) : resolver.existingMemoryHomeFor(cwd);
}
/**
 * Stamp or update `metadata.modified` inside YAML frontmatter to `today` (YYYY-MM-DD).
 * Returns the updated content and the resulting `modified` date (or null if no frontmatter).
 */
export function stampFrontmatterModified(content, today) {
    const match = content.match(FRONTMATTER_BLOCK_RE);
    if (!match)
        return { content, modifiedDate: null };
    const [full, open, body, close] = match;
    let nextBody;
    if (MODIFIED_LINE_RE.test(body)) {
        nextBody = body.replace(MODIFIED_LINE_RE, `$1${today}`);
    }
    else if (METADATA_HEADER_RE.test(body)) {
        nextBody = body.replace(METADATA_HEADER_RE, `$1metadata:\n$1  modified: ${today}`);
    }
    else {
        nextBody = `${body}\nmetadata:\n  modified: ${today}`;
    }
    const updated = `${open}${nextBody}${close}${content.slice(full.length)}`;
    return { content: updated, modifiedDate: today };
}
function upsertMemoryIndex(dir, file, indexLine) {
    const trimmed = indexLine.trim();
    if (!trimmed)
        return false;
    const indexPath = join(dir, "MEMORY.md");
    return withFileLock(indexPath, () => {
        const existing = readIfExists(indexPath) ?? "# Memory Index\n\nTopic index for this project.\n";
        const lines = existing.split(/\r?\n/);
        const needle = `](${file})`;
        let replaced = false;
        const nextLines = lines.map((line) => {
            if (!replaced && line.includes(needle)) {
                replaced = true;
                return trimmed;
            }
            return line;
        });
        if (!replaced) {
            while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
                nextLines.pop();
            }
            nextLines.push(trimmed);
        }
        const output = `${nextLines.join("\n")}\n`;
        atomicWriteFileSync(indexPath, output);
        return true;
    });
}
/** Read NOW.md, MEMORY.md, kickoff pointer, and global digest for a workspace. */
export function readMemoryContext(cwd, opts) {
    const scope = opts?.scope ?? "both";
    const nowDate = opts?.now ?? new Date();
    const resolver = opts?.resolver ?? DEFAULT_RESOLVER;
    const projectDir = scope === "global" ? null : resolver.existingMemoryHomeFor(cwd);
    const globalDir = scope === "project" ? null : existingGlobalMemoryHome();
    const now = projectDir ? readIfExists(join(projectDir, "NOW.md")) : null;
    const index = projectDir ? readIfExists(join(projectDir, "MEMORY.md")) : null;
    const kickoff = projectDir ? kickoffPointer(projectDir, nowDate) : null;
    const globalNow = globalDir ? readIfExists(join(globalDir, "NOW.md")) : null;
    const globalIndex = globalDir ? readIfExists(join(globalDir, "MEMORY.md")) : null;
    const parts = [];
    if (projectDir) {
        parts.push(`# Project Memory (${projectDir})`);
        if (now)
            parts.push("## NOW.md (current state digest)", "", now.trim(), "");
        if (index)
            parts.push("## MEMORY.md (memory index)", "", index.trim(), "");
        if (kickoff)
            parts.push("## Last-session handoff", "", kickoff.trim(), "");
        if (!now && !index && !kickoff)
            parts.push("(project memory directory exists but NOW.md and MEMORY.md are empty/missing)", "");
    }
    if (globalDir) {
        parts.push(`# Global Memory (${globalDir})`);
        if (globalNow)
            parts.push("## Global NOW.md (cross-project digest)", "", globalNow.trim(), "");
        if (globalIndex)
            parts.push("## Global MEMORY.md (cross-project index)", "", globalIndex.trim(), "");
        if (!globalNow && !globalIndex)
            parts.push("(global memory directory exists but NOW.md and MEMORY.md are empty/missing)", "");
    }
    const rendered = parts.length > 0
        ? parts.join("\n").trimEnd()
        : "No persistent memory home found for this project or global scope.";
    return {
        projectDir,
        globalDir,
        now,
        index,
        kickoff,
        globalNow,
        globalIndex,
        rendered,
    };
}
/** List memory files (`MEMORY.md`, `NOW.md`, and sorted topic files) inside a resolved directory. */
export function listMemoryFilesInDir(dir) {
    const topics = topicFiles(dir).sort();
    const extra = ["MEMORY.md", "NOW.md"].filter((f) => existsSync(join(dir, f)));
    return { dir, files: [...extra, ...topics] };
}
/** List memory files for a workspace + scope. Returns null if the memory home does not exist. */
export function listMemoryFiles(cwd, scope = "project", opts) {
    const dir = resolveMemoryDir(cwd, scope, { create: false, resolver: opts?.resolver });
    if (!dir)
        return null;
    return listMemoryFilesInDir(dir);
}
/** Read a memory file inside an already-resolved directory. */
export function readMemoryFileInDir(dir, file) {
    const safe = assertSafeFilename(file);
    const content = readIfExists(join(dir, safe));
    if (content === null)
        return null;
    return { dir, file: safe, content };
}
/** Read a memory file for a workspace + scope. Returns null if memory home or file does not exist. */
export function readMemoryFile(cwd, file, scope = "project", opts) {
    const safe = assertSafeFilename(file);
    const dir = resolveMemoryDir(cwd, scope, { create: false, resolver: opts?.resolver });
    if (!dir)
        return null;
    return readMemoryFileInDir(dir, safe);
}
/** Write a memory file inside an already-resolved directory with locking, atomic write, and guardrails. */
export function writeMemoryFileInDir(dir, opts) {
    const safe = assertSafeFilename(opts.file);
    const scope = opts.scope ?? "project";
    const nowDate = opts.now ?? new Date();
    const today = nowDate.toISOString().slice(0, 10);
    let bootstrapped = false;
    if (!existsSync(dir)) {
        if (scope === "project") {
            const res = bootstrapMemoryHome(dir, nowDate);
            bootstrapped = res.created.length > 0;
        }
        else {
            mkdirSync(dir, { recursive: true });
        }
    }
    let finalContent = opts.content;
    let modifiedDate = parseModified(finalContent);
    if (opts.touchModified !== false && safe !== "MEMORY.md") {
        const stamped = stampFrontmatterModified(finalContent, today);
        finalContent = stamped.content;
        if (stamped.modifiedDate)
            modifiedDate = stamped.modifiedDate;
    }
    const filePath = join(dir, safe);
    withFileLock(filePath, () => {
        atomicWriteFileSync(filePath, finalContent);
    });
    let indexUpdated = false;
    if (safe !== "MEMORY.md" && safe !== "NOW.md" && opts.indexLine) {
        indexUpdated = upsertMemoryIndex(dir, safe, opts.indexLine);
    }
    const warnings = [];
    if (safe !== "MEMORY.md" && safe !== "NOW.md") {
        if (!parseModified(finalContent)) {
            warnings.push("frontmatter metadata.modified missing or malformed");
        }
        const indexContent = readIfExists(join(dir, "MEMORY.md")) ?? "";
        if (!indexContent.includes(`](${safe})`)) {
            warnings.push("not in MEMORY.md index (pass index_line or update MEMORY.md)");
        }
    }
    return {
        dir,
        file: safe,
        scope,
        bytes: Buffer.byteLength(finalContent, "utf-8"),
        modifiedDate,
        indexUpdated,
        bootstrapped,
        warnings,
    };
}
/** Write a memory file for a workspace + scope, auto-creating/bootstrapping the home if absent. */
export function writeMemoryFile(cwd, opts) {
    const scope = opts.scope ?? "project";
    const dir = resolveMemoryDir(cwd, scope, { create: true, resolver: opts.resolver });
    if (!dir) {
        throw new Error(`Unable to resolve memory directory for scope '${scope}'.`);
    }
    return writeMemoryFileInDir(dir, opts);
}
/** Append content to an existing (or new) memory file atomically under a file lock. */
export function appendMemoryFileInDir(dir, opts) {
    const safe = assertSafeFilename(opts.file);
    const scope = opts.scope ?? "project";
    const nowDate = opts.now ?? new Date();
    const today = nowDate.toISOString().slice(0, 10);
    let bootstrapped = false;
    if (!existsSync(dir)) {
        if (scope === "project") {
            const res = bootstrapMemoryHome(dir, nowDate);
            bootstrapped = res.created.length > 0;
        }
        else {
            mkdirSync(dir, { recursive: true });
        }
    }
    const filePath = join(dir, safe);
    const resultContent = withFileLock(filePath, () => {
        const existing = readIfExists(filePath) ?? "";
        let combined = existing + opts.content;
        if (safe !== "MEMORY.md") {
            combined = stampFrontmatterModified(combined, today).content;
        }
        atomicWriteFileSync(filePath, combined);
        return combined;
    });
    return {
        dir,
        file: safe,
        scope,
        bytes: Buffer.byteLength(resultContent, "utf-8"),
        modifiedDate: parseModified(resultContent),
        indexUpdated: false,
        bootstrapped,
        warnings: [],
    };
}
/** Append content to a memory file for a workspace + scope. */
export function appendMemoryFile(cwd, opts) {
    const scope = opts.scope ?? "project";
    const dir = resolveMemoryDir(cwd, scope, { create: true, resolver: opts.resolver });
    if (!dir) {
        throw new Error(`Unable to resolve memory directory for scope '${scope}'.`);
    }
    return appendMemoryFileInDir(dir, opts);
}
