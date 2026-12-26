import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { redact } from "./classify.js";
import { homeRoot } from "./paths.js";
const MAX_STRING_LEN = 500;
const MAX_LOG_BYTES = 512 * 1024;
const SENSITIVE_SNAKE_OR_EXACT = /(?:^|[_-])(?:token|password|passwd|secret|api[-_]?key|authorization|auth)$/i;
const SENSITIVE_CAMEL = /(?:Token|Password|Passwd|Secret|ApiKey|Authorization)$/;
function isSensitiveKey(key) {
    return SENSITIVE_SNAKE_OR_EXACT.test(key) || SENSITIVE_CAMEL.test(key);
}
/** True only when opt-in debug tracing is explicitly enabled via env. */
export function isDebugEnabled() {
    return process.env.AGENT_MEMORY_DEBUG === "1";
}
/** Path to the shared redacted hook debug JSONL log. */
export function debugLogPath() {
    return join(homeRoot(), "debug.log");
}
function sanitizeString(value) {
    return redact(value).slice(0, MAX_STRING_LEN);
}
function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
    if (value === null || value === undefined)
        return value;
    if (typeof value === "string")
        return sanitizeString(value);
    if (typeof value === "number" || typeof value === "boolean")
        return value;
    if (typeof value === "bigint")
        return String(value);
    if (typeof value !== "object")
        return undefined;
    if (seen.has(value))
        return "[circular]";
    seen.add(value);
    if (value instanceof Error) {
        return {
            name: sanitizeString(value.name),
            message: sanitizeString(value.message),
        };
    }
    if (Array.isArray(value)) {
        if (depth >= 4)
            return "[array]";
        return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1, seen));
    }
    if (depth >= 4) {
        try {
            return sanitizeString(JSON.stringify(value) ?? "[object]");
        }
        catch {
            return "[object]";
        }
    }
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 50)) {
        if (v === undefined)
            continue;
        if (isSensitiveKey(k)) {
            out[k] = "<redacted>";
        }
        else {
            out[k] = sanitizeValue(v, depth + 1, seen);
        }
    }
    return out;
}
/**
 * Append a redacted JSONL trace entry to `debug.log` when `AGENT_MEMORY_DEBUG=1`.
 * Fails open on all I/O errors and performs zero filesystem I/O when disabled.
 */
export function debugTrace(event, info = {}) {
    if (!isDebugEnabled())
        return;
    try {
        const path = debugLogPath();
        mkdirSync(dirname(path), { recursive: true });
        try {
            if (statSync(path).size >= MAX_LOG_BYTES) {
                renameSync(path, `${path}.1`);
            }
        }
        catch {
            // File may not exist yet; continue to append.
        }
        const entry = {
            ts: new Date().toISOString(),
            event: sanitizeString(event),
        };
        if (info.harness !== undefined)
            entry.harness = sanitizeString(info.harness);
        if (info.keys !== undefined)
            entry.keys = info.keys.slice(0, 100).map((k) => sanitizeString(String(k)));
        if (info.cwd !== undefined)
            entry.cwd = sanitizeString(info.cwd);
        if (info.mapped !== undefined)
            entry.mapped = sanitizeValue(info.mapped);
        if (info.note !== undefined)
            entry.note = sanitizeString(info.note);
        appendFileSync(path, JSON.stringify(entry) + "\n", "utf-8");
    }
    catch {
        // Completely fail-open: debug logging must never break hook execution.
    }
}
/** Return the last `lines` JSONL lines from `debugLogPath()`, or `[]` if missing. */
export function readDebugTail(lines = 50) {
    if (!Number.isFinite(lines) || lines <= 0)
        return [];
    try {
        const content = readFileSync(debugLogPath(), "utf-8");
        const nonEmpty = content.split(/\r?\n/).filter((line) => line.length > 0);
        return nonEmpty.slice(-Math.floor(lines));
    }
    catch {
        return [];
    }
}
