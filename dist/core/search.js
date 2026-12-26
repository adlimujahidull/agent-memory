/** Retrieval ladder stage 1 (spec §11): zero-dep section-aware multi-term AND
 *  search over topic files, ranked by heading bonus + term occurrences.
 *  Stage 2 (embeddings) only on the spec's trigger conditions. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { collectUniqueHits, topicFiles } from "./recall.js";
const DEFAULT_LIMIT = 10;
const MAX_LINE = 160;
const HEADING_RE = /^#{1,6}\s+(.+)$/;
const FENCE_RE = /^(?:```|~~~)/;
const HEADING_MATCH_BONUS = 3;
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
        const hits = [];
        for (const name of topicFiles(memoryDir)) {
            let text;
            try {
                text = readFileSync(join(memoryDir, name), "utf-8");
            }
            catch {
                continue;
            }
            for (const section of splitSections(text)) {
                const sectionText = section.headingLine
                    ? `${section.headingLine}\n${section.lines.join("\n")}`
                    : section.lines.join("\n");
                const sectionLower = sectionText.toLowerCase();
                if (!terms.every((t) => sectionLower.includes(t)))
                    continue;
                const headingLower = (section.heading ?? "").toLowerCase();
                let score = 0;
                for (const t of terms) {
                    score += countOccurrences(sectionLower, t);
                    if (headingLower.includes(t))
                        score += HEADING_MATCH_BONUS;
                }
                const hit = {
                    file: name,
                    line: pickSnippetLine(section, terms),
                    score,
                };
                if (section.heading)
                    hit.heading = section.heading;
                hits.push(hit);
            }
        }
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
    return collectUniqueHits(dirs, limit, (d) => searchTopics(d, query, { limit }));
}
