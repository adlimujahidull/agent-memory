/**
 * In-memory `mtime`-validated cache for long-running MCP server processes.
 *
 * Avoids repeated `readFileSync`, YAML frontmatter parsing, section splitting,
 * and `inactiveTopics` computation when memory files have not changed on disk.
 * Zero external dependencies; matches `src/core/search.ts` BM25-lite + heading
 * bonus + recency boost scoring semantics.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ageDays, inactiveTopics, parseModified, parseSupersedes, parseType, parseValidUntil, staleThreshold, } from "../core/audit.js";
const DEFAULT_LIMIT = 10;
const MAX_LINE = 160;
const HEADING_RE = /^#{1,6}\s+(.+)$/;
const FENCE_RE = /^(?:```|~~~)/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const DESCRIPTION_RE = /^[ \t]*description:[ \t]*(.+?)\s*$/m;
const HEADING_MATCH_BONUS = 3;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
function parseDescription(content) {
    const fm = content.match(FRONTMATTER_RE)?.[1];
    if (!fm)
        return null;
    const m = fm.match(DESCRIPTION_RE);
    if (!m)
        return null;
    const raw = m[1].trim();
    if (!raw)
        return null;
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
        const unquoted = raw.slice(1, -1).trim();
        return unquoted || null;
    }
    return raw;
}
function buildCachedSections(text) {
    const rawSections = [];
    let current = { headingLine: "", lines: [] };
    let fence = null;
    for (const rawLine of text.split("\n")) {
        const fm = rawLine.trimStart().match(FENCE_RE);
        if (fm && (fence === null || fm[0] === fence)) {
            fence = fence === null ? fm[0] : null;
            current.lines.push(rawLine);
            continue;
        }
        const m = fence === null ? rawLine.match(HEADING_RE) : null;
        if (m) {
            if (current.heading !== undefined || current.lines.some((l) => l.trim().length > 0)) {
                rawSections.push(current);
            }
            current = { heading: m[1].trim(), headingLine: rawLine, lines: [] };
        }
        else {
            current.lines.push(rawLine);
        }
    }
    if (current.heading !== undefined || current.lines.some((l) => l.trim().length > 0)) {
        rawSections.push(current);
    }
    return rawSections.map((s) => {
        const lower = (s.headingLine ? `${s.headingLine}\n${s.lines.join("\n")}` : s.lines.join("\n")).toLowerCase();
        const wordCount = lower.match(/\S+/g)?.length ?? 0;
        const section = { headingLine: s.headingLine, lines: s.lines, lower, wordCount };
        if (s.heading !== undefined)
            section.heading = s.heading;
        return section;
    });
}
function countOccurrences(haystack, needle) {
    let count = 0;
    let pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
        count++;
        pos += needle.length;
    }
    return count;
}
function pickSnippetLine(section, terms) {
    let bestLine = "";
    let bestScore = 0;
    let firstNonEmpty = "";
    for (const raw of section.lines) {
        const trimmed = raw.trim();
        if (!trimmed)
            continue;
        if (!firstNonEmpty)
            firstNonEmpty = trimmed;
        const lower = trimmed.toLowerCase();
        let distinct = 0;
        let occ = 0;
        for (const t of terms) {
            const n = countOccurrences(lower, t);
            if (n > 0) {
                distinct++;
                occ += n;
            }
        }
        const lineScore = distinct * 100 + occ;
        if (lineScore > bestScore) {
            bestScore = lineScore;
            bestLine = trimmed;
        }
    }
    const chosen = bestScore > 0 ? bestLine : (section.headingLine.trim() || firstNonEmpty);
    return chosen.slice(0, MAX_LINE);
}
function recencyBoostFromModified(modified, today) {
    const age = modified ? ageDays(modified, today) : null;
    return age === null ? 1 : 1 + 0.15 / (1 + Math.max(0, age) / 30);
}
function isTopicFile(name) {
    return name !== "MEMORY.md" && name !== "NOW.md";
}
function parseFileEntry(name, content, mtimeMs, size) {
    return {
        name,
        content,
        mtimeMs,
        size,
        type: parseType(content),
        modified: parseModified(content),
        validUntil: parseValidUntil(content),
        supersedes: parseSupersedes(content),
        description: parseDescription(content),
        sections: isTopicFile(name) ? buildCachedSections(content) : [],
    };
}
function computeDerivedState(dir, files, today) {
    const contentMap = {};
    for (const [name, entry] of files) {
        contentMap[name] = entry.content;
    }
    const inactive = inactiveTopics(contentMap, today);
    let totalActiveSections = 0;
    let totalDlActive = 0;
    let totalAllSections = 0;
    let totalDlAll = 0;
    for (const entry of files.values()) {
        if (!isTopicFile(entry.name))
            continue;
        const isInactive = inactive.has(entry.name);
        for (const s of entry.sections) {
            totalAllSections++;
            totalDlAll += s.wordCount;
            if (!isInactive) {
                totalActiveSections++;
                totalDlActive += s.wordCount;
            }
        }
    }
    const avgdlActive = totalActiveSections > 0 ? totalDlActive / totalActiveSections || 1 : 1;
    const avgdlAll = totalAllSections > 0 ? totalDlAll / totalAllSections || 1 : 1;
    return {
        dir,
        today,
        files,
        inactive,
        totalActiveSections,
        avgdlActive,
        totalAllSections,
        avgdlAll,
    };
}
function searchSnapshot(snapshot, scope, terms, limit, includeInactive, today) {
    const totalSections = includeInactive ? snapshot.totalAllSections : snapshot.totalActiveSections;
    if (totalSections === 0)
        return [];
    const avgdl = includeInactive ? snapshot.avgdlAll : snapshot.avgdlActive;
    const df = new Array(terms.length).fill(0);
    const candidates = [];
    for (const entry of snapshot.files.values()) {
        if (!isTopicFile(entry.name))
            continue;
        if (!includeInactive && snapshot.inactive.has(entry.name))
            continue;
        const recency = recencyBoostFromModified(entry.modified, today);
        for (const section of entry.sections) {
            const tfs = new Array(terms.length);
            let allMatch = true;
            for (let i = 0; i < terms.length; i++) {
                const n = countOccurrences(section.lower, terms[i]);
                if (n > 0) {
                    df[i]++;
                }
                else {
                    allMatch = false;
                }
                tfs[i] = n;
            }
            if (allMatch) {
                candidates.push({ file: entry.name, section, tfs, recency });
            }
        }
    }
    if (candidates.length === 0)
        return [];
    const idfs = df.map((d) => Math.log(1 + (totalSections - d + 0.5) / (d + 0.5)));
    const hits = candidates.map(({ file, section, tfs, recency }) => {
        const headingLower = (section.heading ?? "").toLowerCase();
        let score = 0;
        for (let i = 0; i < terms.length; i++) {
            const tf = tfs[i];
            const satTf = (tf * (BM25_K1 + 1)) /
                (tf + BM25_K1 * (1 - BM25_B + (BM25_B * section.wordCount) / avgdl));
            score += idfs[i] * (satTf + (headingLower.includes(terms[i]) ? HEADING_MATCH_BONUS : 0));
        }
        const hit = {
            file,
            line: pickSnippetLine(section, terms),
            score: score * recency,
            scope,
        };
        if (section.heading)
            hit.heading = section.heading;
        return hit;
    });
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
}
/** Create an in-memory `mtime`-validated cache for MCP memory directories. */
export function createMcpCache() {
    const snapshots = new Map();
    function getSnapshot(dir, today) {
        const effectiveToday = today ?? new Date().toISOString().slice(0, 10);
        let names;
        try {
            names = readdirSync(dir);
        }
        catch {
            snapshots.delete(dir);
            return null;
        }
        const prevSnap = snapshots.get(dir);
        const files = prevSnap ? prevSnap.files : new Map();
        const seen = new Set();
        let changed = !prevSnap;
        for (const name of names) {
            if (!name.endsWith(".md") || name.startsWith("backup-"))
                continue;
            const fullPath = join(dir, name);
            let st;
            try {
                st = statSync(fullPath);
            }
            catch {
                continue;
            }
            if (!st.isFile())
                continue;
            seen.add(name);
            const prev = files.get(name);
            if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
                continue;
            }
            let content;
            try {
                content = readFileSync(fullPath, "utf-8");
            }
            catch {
                continue;
            }
            files.set(name, parseFileEntry(name, content, st.mtimeMs, st.size));
            changed = true;
        }
        for (const existing of files.keys()) {
            if (!seen.has(existing)) {
                files.delete(existing);
                changed = true;
            }
        }
        if (!changed && prevSnap && prevSnap.today === effectiveToday) {
            return prevSnap;
        }
        const nextSnap = computeDerivedState(dir, files, effectiveToday);
        snapshots.set(dir, nextSnap);
        return nextSnap;
    }
    function search(dirs, query, opts) {
        const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
        if (terms.length === 0)
            return [];
        const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
        if (limit === 0)
            return [];
        const includeInactive = opts?.includeInactive ?? false;
        const today = opts?.today ?? new Date().toISOString().slice(0, 10);
        const seen = new Set();
        const combined = [];
        for (const { dir, scope } of dirs) {
            if (!dir)
                continue;
            const snap = getSnapshot(dir, today);
            if (!snap)
                continue;
            const dirHits = searchSnapshot(snap, scope, terms, limit, includeInactive, today);
            for (const hit of dirHits) {
                const key = `${hit.file}\0${hit.line}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                combined.push(hit);
            }
        }
        combined.sort((a, b) => b.score - a.score);
        return combined.slice(0, limit);
    }
    function listRich(dir, today) {
        const snap = getSnapshot(dir, today);
        if (!snap)
            return [];
        const entries = [];
        for (const file of snap.files.values()) {
            let status = "active";
            let statusDetail;
            const inactiveReason = snap.inactive.get(file.name);
            if (inactiveReason) {
                status = inactiveReason.startsWith("expired") ? "expired" : "superseded";
                statusDetail = inactiveReason;
            }
            else if (file.name !== "MEMORY.md" && file.modified) {
                const age = ageDays(file.modified, snap.today);
                const threshold = staleThreshold(file.name, file.type);
                if (age !== null && age > threshold) {
                    status = "stale";
                    statusDetail = `not updated for ${age} days (threshold ${threshold})`;
                }
            }
            const item = {
                name: file.name,
                type: file.type,
                modified: file.modified,
                status,
                description: file.description,
            };
            if (statusDetail !== undefined)
                item.statusDetail = statusDetail;
            entries.push(item);
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return entries;
    }
    function invalidate(dir) {
        if (dir !== undefined) {
            snapshots.delete(dir);
        }
        else {
            snapshots.clear();
        }
    }
    return {
        getSnapshot,
        search,
        listRich,
        invalidate,
    };
}
