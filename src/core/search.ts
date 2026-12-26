/** Retrieval ladder stage 1 (spec §11): zero-dep section-aware multi-term AND
 *  search over topic files, ranked by BM25-lite + heading bonus + recency boost. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ageDays, inactiveTopics, parseModified } from "./audit.ts";
import { collectUniqueHits, topicFiles } from "./recall.ts";

export interface SearchHit { file: string; line: string; heading?: string; score?: number; }
export interface Section { heading?: string; headingLine: string; lines: string[]; }

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const HEADING_MATCH_BONUS = 3;

const DEFAULT_LIMIT = 10;
const MAX_LINE = 160;
const HEADING_RE = /^#{1,6}\s+(.+)$/;
const FENCE_RE = /^(?:```|~~~)/;

export function recencyBoost(modified: string | null, today: string): number {
	const age = modified ? ageDays(modified, today) : null;
	return age === null ? 1 : 1 + 0.15 / (1 + Math.max(0, age) / 30);
}

export function splitSections(text: string): Section[] {
	const sections: Section[] = [];
	let current: Section = { headingLine: "", lines: [] };
	let fence: string | null = null;
	const flush = () => {
		if (current.heading !== undefined || current.lines.some((l) => l.trim().length > 0)) sections.push(current);
	};
	for (const rawLine of text.split("\n")) {
		const fm = rawLine.trimStart().match(FENCE_RE);
		if (fm && (fence === null || fm[0] === fence)) {
			fence = fence === null ? fm[0] : null;
			current.lines.push(rawLine);
			continue;
		}
		const m = fence === null ? rawLine.match(HEADING_RE) : null;
		if (m) {
			flush();
			current = { heading: m[1].trim(), headingLine: rawLine, lines: [] };
		} else {
			current.lines.push(rawLine);
		}
	}
	flush();
	return sections;
}

export function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	for (let pos = 0; (pos = haystack.indexOf(needle, pos)) !== -1; pos += needle.length) count++;
	return count;
}

export function pickSnippetLine(section: Section, terms: string[]): string {
	let bestLine = "", bestScore = 0, firstNonEmpty = "";
	for (const raw of section.lines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		if (!firstNonEmpty) firstNonEmpty = trimmed;
		const lower = trimmed.toLowerCase();
		let distinct = 0, occ = 0;
		for (const t of terms) {
			const n = countOccurrences(lower, t);
			if (n > 0) { distinct++; occ += n; }
		}
		const lineScore = distinct * 100 + occ;
		if (lineScore > bestScore) { bestScore = lineScore; bestLine = trimmed; }
	}
	return (bestScore > 0 ? bestLine : (section.headingLine.trim() || firstNonEmpty)).slice(0, MAX_LINE);
}

export function scoreSection(
	terms: string[], tfs: number[], idfs: number[], dl: number, avgdl: number, heading?: string,
): number {
	const headingLower = (heading ?? "").toLowerCase();
	let score = 0;
	for (let i = 0; i < terms.length; i++) {
		const tf = tfs[i];
		const satTf = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / avgdl));
		score += idfs[i] * (satTf + (headingLower.includes(terms[i]) ? HEADING_MATCH_BONUS : 0));
	}
	return score;
}

/** Search topic files section-by-section with multi-term AND matching and relevance ranking. */
export function searchTopics(
	memoryDir: string, query: string, opts?: { limit?: number; includeInactive?: boolean },
): SearchHit[] {
	try {
		const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
		const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
		if (!terms.length || !limit) return [];

		const today = new Date().toISOString().slice(0, 10);
		const df = new Array<number>(terms.length).fill(0);
		const candidates: { file: string; section: Section; tfs: number[]; dl: number; recency: number }[] = [];
		let totalSections = 0, totalDl = 0;

		const files: Record<string, string> = {};
		for (const name of topicFiles(memoryDir)) {
			try { files[name] = readFileSync(join(memoryDir, name), "utf-8"); } catch {}
		}
		const inactive = opts?.includeInactive ? new Map<string, string>() : inactiveTopics(files, today);

		for (const [name, text] of Object.entries(files)) {
			if (inactive.has(name)) continue;
			const recency = recencyBoost(parseModified(text), today);
			for (const section of splitSections(text)) {
				const sectionLower = (section.headingLine ? `${section.headingLine}\n${section.lines.join("\n")}` : section.lines.join("\n")).toLowerCase();
				const dl = sectionLower.match(/\S+/g)?.length ?? 0;
				totalSections++;
				totalDl += dl;
				const tfs = terms.map((t, i) => {
					const n = countOccurrences(sectionLower, t);
					if (n > 0) df[i]++;
					return n;
				});
				if (tfs.every((n) => n > 0)) candidates.push({ file: name, section, tfs, dl, recency });
			}
		}

		if (!candidates.length) return [];
		const avgdl = totalDl / totalSections || 1;
		const idfs = df.map((d) => Math.log(1 + (totalSections - d + 0.5) / (d + 0.5)));
		const hits: SearchHit[] = candidates.map(({ file, section, tfs, dl, recency }) => {
			const hit: SearchHit = { file, line: pickSnippetLine(section, terms), score: scoreSection(terms, tfs, idfs, dl, avgdl, section.heading) * recency };
			if (section.heading) hit.heading = section.heading;
			return hit;
		});
		return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit);
	} catch {
		return [];
	}
}

/** Search across multiple memory directories in priority order, deduplicating and capping hits. */
export function searchTopicsAcross(
	dirs: string[], query: string, opts?: { limit?: number; includeInactive?: boolean },
): SearchHit[] {
	const limit = Math.max(0, opts?.limit ?? DEFAULT_LIMIT);
	if (!limit) return [];
	return collectUniqueHits(dirs, limit, (d) => searchTopics(d, query, { limit, includeInactive: opts?.includeInactive }));
}
