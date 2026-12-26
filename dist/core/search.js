/** Retrieval ladder stage 1 (spec §11): zero-dep section-aware multi-term AND
 *  search over topic files, ranked by BM25-lite + heading bonus + recency boost.
 *  Stage 2 (embeddings) only on the spec's trigger conditions. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ageDays, inactiveTopics, parseModified } from "./audit.js";
import { collectUniqueHits, topicFiles } from "./recall.js";
const DEFAULT_LIMIT = 10;
const MAX_LINE = 160;
const HEADING_RE = /^#{1,6}\s+(.+)$/;
const FENCE_RE = /^(?:```|~~~)/;
const HEADING_MATCH_BONUS = 3;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
function recencyBoost(text, today) {
    const mod = parseModified(text);
    const age = mod ? ageDays(mod, today) : null;
    return age === null ? 1 : 1 + 0.15 / (1 + Math.max(0, age) / 30);
}
function splitSections(text) {
    const sections = [];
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
                sections.push(current);
            }
            current = { heading: m[1].trim(), headingLine: rawLine, lines: [] };
        }
        else {
            current.lines.push(rawLine);
        }
    }
    if (current.heading !== undefined || current.lines.some((l) => l.trim().length > 0)) {
        sections.push(current);
    }
    return sections;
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
/** Search topic files section-by-section with multi-term AND matching and relevance ranking. */
export function searchTopics(memoryDir, query, opts) {
    try {
        const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
        if (terms.length === 0)
            return [];
        const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
        if (limit === 0)
            return [];
        const today = new Date().toISOString().slice(0, 10);
        const df = new Array(terms.length).fill(0);
        const candidates = [];
        let totalSections = 0;
        let totalDl = 0;
        const files = {};
        for (const name of topicFiles(memoryDir)) {
            try {
                files[name] = readFileSync(join(memoryDir, name), "utf-8");
            }
            catch {
                continue;
            }
        }
        const inactive = opts?.includeInactive ? new Map() : inactiveTopics(files, today);
        for (const [name, text] of Object.entries(files)) {
            if (inactive.has(name))
                continue;
            const recency = recencyBoost(text, today);
            for (const section of splitSections(text)) {
                const sectionLower = (section.headingLine ? `${section.headingLine}\n${section.lines.join("\n")}` : section.lines.join("\n")).toLowerCase();
                const dl = sectionLower.match(/\S+/g)?.length ?? 0;
                totalSections++;
                totalDl += dl;
                const tfs = terms.map((t, i) => {
                    const n = countOccurrences(sectionLower, t);
                    if (n > 0)
                        df[i]++;
                    return n;
                });
                if (tfs.every((n) => n > 0))
                    candidates.push({ file: name, section, tfs, dl, recency });
            }
        }
        if (candidates.length === 0)
            return [];
        const avgdl = totalDl / totalSections || 1;
        const idfs = df.map((d) => Math.log(1 + (totalSections - d + 0.5) / (d + 0.5)));
        const hits = candidates.map(({ file, section, tfs, dl, recency }) => {
            const headingLower = (section.heading ?? "").toLowerCase();
            let score = 0;
            for (let i = 0; i < terms.length; i++) {
                const tf = tfs[i];
                const satTf = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / avgdl));
                score += idfs[i] * (satTf + (headingLower.includes(terms[i]) ? HEADING_MATCH_BONUS : 0));
            }
            const hit = { file, line: pickSnippetLine(section, terms), score: score * recency };
            if (section.heading)
                hit.heading = section.heading;
            return hit;
        });
        hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        return hits.slice(0, limit);
    }
    catch {
        return [];
    }
}
/** Search across multiple memory directories in priority order, deduplicating and capping hits. */
export function searchTopicsAcross(dirs, query, opts) {
    const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
    if (limit === 0)
        return [];
    return collectUniqueHits(dirs, limit, (d) => searchTopics(d, query, { limit, includeInactive: opts?.includeInactive }));
}
