/** Recall (spec §11): on capture, grep topic files for the failure signature.
 *  Matching is shared with distill via isSignatureCovered(): fast-path 40-char
 *  signature core substring, with a token-overlap fallback for paraphrased notes. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inactiveTopics } from "./audit.js";
const DEFAULT_MAX_HITS = 2;
const MAX_MESSAGE_CHARS = 400;
const MAX_SNIPPET_CHARS = 120;
/** Cores shorter than this substring-match failure words in almost any topic. */
const MIN_CORE_CHARS = 10;
const MIN_OVERLAP_TOKENS = 3;
const OVERLAP_RATIO = 0.6;
const NOISE_TOKENS = new Set([
    "error",
    "failed",
    "status",
    "exit",
    "command",
    "file",
    "line",
    "with",
    "from",
    "that",
    "this",
    "unknown",
]);
export function signatureCore(signature) {
    return signature.slice(0, 40).toLowerCase();
}
/** Extract meaningful unique lowercase tokens (>= 4 chars) filtering generic failure noise words. */
export function tokenizeSignature(text) {
    const raw = text.toLowerCase().match(/[a-z0-9_-]{4,}/g) ?? [];
    const seen = new Set();
    for (const tok of raw) {
        if (!NOISE_TOKENS.has(tok))
            seen.add(tok);
    }
    return [...seen];
}
/** Match a normalized failure signature against a topic file's text via fast-path
 *  core substring or token-overlap fallback. Returns the best snippet line or null. */
export function matchTopicSignature(topicText, signature) {
    const lower = topicText.toLowerCase();
    const core = signatureCore(signature);
    if (core.length >= MIN_CORE_CHARS) {
        const at = lower.indexOf(core);
        if (at !== -1) {
            const lineStart = topicText.lastIndexOf("\n", at) + 1;
            const lineEnd = topicText.indexOf("\n", at);
            return {
                line: topicText.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim().slice(0, MAX_SNIPPET_CHARS),
            };
        }
    }
    const tokens = tokenizeSignature(signature);
    if (tokens.length < MIN_OVERLAP_TOKENS)
        return null;
    const required = Math.max(MIN_OVERLAP_TOKENS, Math.ceil(tokens.length * OVERLAP_RATIO));
    const matchedTokens = tokens.filter((tok) => lower.includes(tok));
    if (matchedTokens.length < required)
        return null;
    let bestLine = "";
    let bestCount = 0;
    for (const rawLine of topicText.split("\n")) {
        const lineLower = rawLine.toLowerCase();
        let count = 0;
        for (const tok of matchedTokens) {
            if (lineLower.includes(tok))
                count++;
        }
        if (count > bestCount) {
            bestCount = count;
            bestLine = rawLine.trim();
        }
    }
    return bestCount > 0 ? { line: bestLine.slice(0, MAX_SNIPPET_CHARS) } : null;
}
/** Shared coverage check used by distill/doctor so lesson suppression and recall agree. */
export function isSignatureCovered(signature, topicContents) {
    return topicContents.some((t) => matchTopicSignature(t, signature) !== null);
}
/** The ONE owner of the topic-file filter — import this, don't copy it. */
export function topicFiles(memoryDir) {
    try {
        return readdirSync(memoryDir).filter((n) => n.endsWith(".md") && n !== "MEMORY.md" && n !== "NOW.md" && !n.startsWith("backup-"));
    }
    catch {
        return [];
    }
}
export function findRecall(memoryDir, signature, opts) {
    try {
        const core = signatureCore(signature);
        const tokens = tokenizeSignature(signature);
        if (core.length < MIN_CORE_CHARS && tokens.length < MIN_OVERLAP_TOKENS)
            return [];
        const max = opts?.maxHits ?? DEFAULT_MAX_HITS;
        const files = {};
        for (const name of topicFiles(memoryDir)) {
            try {
                if (!statSync(join(memoryDir, name)).isFile())
                    continue;
                files[name] = readFileSync(join(memoryDir, name), "utf-8");
            }
            catch {
                continue;
            }
        }
        const inactive = inactiveTopics(files, opts?.today ?? new Date().toISOString().slice(0, 10));
        const hits = [];
        for (const [name, text] of Object.entries(files)) {
            if (hits.length >= max)
                break;
            if (inactive.has(name))
                continue;
            const match = matchTopicSignature(text, signature);
            if (!match)
                continue;
            hits.push({ file: name, line: match.line });
        }
        return hits;
    }
    catch {
        return []; // fail open (spec §10)
    }
}
/** Query multiple memory directories in priority order, deduplicating by (file, line). */
export function collectUniqueHits(dirs, limit, queryFn) {
    const seen = new Set();
    const hits = [];
    for (const d of dirs) {
        if (!d)
            continue;
        for (const h of queryFn(d)) {
            const key = `${h.file}\0${h.line}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            hits.push(h);
            if (hits.length >= limit)
                return hits;
        }
    }
    return hits;
}
export function findRecallAcross(dirs, signature, opts) {
    const max = opts?.maxHits ?? DEFAULT_MAX_HITS;
    return collectUniqueHits(dirs, max, (d) => findRecall(d, signature, { maxHits: max }));
}
export function renderRecall(hits) {
    if (hits.length === 0)
        return null;
    const body = hits
        .map((h) => `- ${h.file}: ${h.line}`)
        .join("\n");
    return `Known fix — this failure is already documented:\n${body}`.slice(0, MAX_MESSAGE_CHARS);
}
