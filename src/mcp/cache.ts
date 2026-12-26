/** In-memory `mtime`-validated cache for long-running MCP server processes. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ageDays, inactiveTopics, parseModified, parseSupersedes, parseType, parseValidUntil, staleThreshold } from "../core/audit.ts";
import { countOccurrences, pickSnippetLine, recencyBoost, scoreSection, type Section, splitSections } from "../core/search.ts";

export interface CachedSection extends Section { lower: string; wordCount: number; }
export interface CachedFile {
	name: string; content: string; mtimeMs: number; size: number; type: string | null;
	modified: string | null; validUntil: string | null; supersedes: string[]; description: string | null; sections: CachedSection[];
}
export interface DirSnapshot {
	dir: string; today: string; files: Map<string, CachedFile>; inactive: Map<string, string>;
	totalActiveSections: number; avgdlActive: number; totalAllSections: number; avgdlAll: number;
}
export interface ScopedSearchDir { dir: string; scope: "project" | "global"; }
export interface CachedSearchHit { file: string; line: string; heading?: string; score: number; scope: "project" | "global"; }
export interface RichFileEntry {
	name: string; type: string | null; modified: string | null;
	status: "active" | "stale" | "expired" | "superseded"; statusDetail?: string; description: string | null;
}
export interface McpMemoryCache {
	getSnapshot(dir: string, today?: string): DirSnapshot | null;
	search(dirs: ScopedSearchDir[], query: string, opts?: { limit?: number; includeInactive?: boolean; today?: string }): CachedSearchHit[];
	listRich(dir: string, today?: string): RichFileEntry[];
	invalidate(dir?: string): void;
}

const isTopic = (name: string) => name !== "MEMORY.md" && name !== "NOW.md";
const isoToday = () => new Date().toISOString().slice(0, 10);
const parseDescription = (content: string): string | null => {
	const raw = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1].match(/^[ \t]*description:[ \t]*(.+?)\s*$/m)?.[1].trim();
	return !raw ? null : (raw[0] === '"' && raw.at(-1) === '"') || (raw[0] === "'" && raw.at(-1) === "'") ? raw.slice(1, -1).trim() || null : raw;
};

function parseFileEntry(name: string, content: string, mtimeMs: number, size: number): CachedFile {
	const sections: CachedSection[] = isTopic(name) ? splitSections(content).map((s) => {
		const lower = (s.headingLine ? `${s.headingLine}\n${s.lines.join("\n")}` : s.lines.join("\n")).toLowerCase();
		return { ...s, lower, wordCount: lower.match(/\S+/g)?.length ?? 0 };
	}) : [];
	return { name, content, mtimeMs, size, sections, type: parseType(content), modified: parseModified(content), validUntil: parseValidUntil(content), supersedes: parseSupersedes(content), description: parseDescription(content) };
}

function computeDerivedState(dir: string, files: Map<string, CachedFile>, today: string): DirSnapshot {
	const inactive = inactiveTopics(Object.fromEntries([...files].map(([k, v]) => [k, v.content])), today);
	let totalActiveSections = 0, totalDlActive = 0, totalAllSections = 0, totalDlAll = 0;
	for (const entry of files.values()) {
		if (!isTopic(entry.name)) continue;
		const active = !inactive.has(entry.name);
		for (const s of entry.sections) {
			totalAllSections++; totalDlAll += s.wordCount;
			if (active) { totalActiveSections++; totalDlActive += s.wordCount; }
		}
	}
	return {
		dir, today, files, inactive, totalActiveSections, totalAllSections,
		avgdlActive: totalActiveSections > 0 ? totalDlActive / totalActiveSections || 1 : 1,
		avgdlAll: totalAllSections > 0 ? totalDlAll / totalAllSections || 1 : 1,
	};
}

function searchSnapshot(
	snap: DirSnapshot, scope: "project" | "global", terms: string[], limit: number, includeInactive: boolean, today: string,
): CachedSearchHit[] {
	const totalSections = includeInactive ? snap.totalAllSections : snap.totalActiveSections;
	if (!totalSections) return [];
	const avgdl = includeInactive ? snap.avgdlAll : snap.avgdlActive;
	const df = new Array<number>(terms.length).fill(0);
	const candidates: { file: string; section: CachedSection; tfs: number[]; recency: number }[] = [];
	for (const entry of snap.files.values()) {
		if (!isTopic(entry.name) || (!includeInactive && snap.inactive.has(entry.name))) continue;
		const recency = recencyBoost(entry.modified, today);
		for (const section of entry.sections) {
			let allMatch = true;
			const tfs = terms.map((t, i) => {
				const n = countOccurrences(section.lower, t);
				if (n > 0) df[i]++; else allMatch = false;
				return n;
			});
			if (allMatch) candidates.push({ file: entry.name, section, tfs, recency });
		}
	}
	if (!candidates.length) return [];
	const idfs = df.map((d) => Math.log(1 + (totalSections - d + 0.5) / (d + 0.5)));
	return candidates.map(({ file, section, tfs, recency }): CachedSearchHit => {
		const score = scoreSection(terms, tfs, idfs, section.wordCount, avgdl, section.heading) * recency;
		const line = pickSnippetLine(section, terms);
		return section.heading ? { file, line, heading: section.heading, score, scope } : { file, line, score, scope };
	}).sort((a, b) => b.score - a.score).slice(0, limit);
}
export function createMcpCache(): McpMemoryCache {
	const snapshots = new Map<string, DirSnapshot>();
	function getSnapshot(dir: string, today = isoToday()): DirSnapshot | null {
		let names: string[];
		try { names = readdirSync(dir); } catch { snapshots.delete(dir); return null; }
		const prevSnap = snapshots.get(dir), files = prevSnap?.files ?? new Map<string, CachedFile>(), seen = new Set<string>();
		let changed = !prevSnap;
		for (const name of names) {
			if (!name.endsWith(".md") || name.startsWith("backup-")) continue;
			const fullPath = join(dir, name);
			try {
				const st = statSync(fullPath);
				if (!st.isFile()) continue;
				seen.add(name);
				const prev = files.get(name);
				if (prev?.mtimeMs === st.mtimeMs && prev.size === st.size) continue;
				files.set(name, parseFileEntry(name, readFileSync(fullPath, "utf-8"), st.mtimeMs, st.size));
				changed = true;
			} catch {}
		}
		for (const existing of files.keys()) if (!seen.has(existing)) { files.delete(existing); changed = true; }
		if (!changed && prevSnap && prevSnap.today === today) return prevSnap;
		const nextSnap = computeDerivedState(dir, files, today);
		return snapshots.set(dir, nextSnap), nextSnap;
	}
	return {
		getSnapshot,
		search(dirs, query, opts) {
			const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))], limit = Math.max(0, opts?.limit ?? 10);
			if (!terms.length || !limit) return [];
			const includeInactive = opts?.includeInactive ?? false, today = opts?.today ?? isoToday();
			const seen = new Set<string>(), combined: CachedSearchHit[] = [];
			for (const { dir, scope } of dirs) {
				const snap = dir ? getSnapshot(dir, today) : null;
				if (!snap) continue;
				for (const hit of searchSnapshot(snap, scope, terms, limit, includeInactive, today)) {
					const key = `${hit.file}\0${hit.line}`;
					if (!seen.has(key)) { seen.add(key); combined.push(hit); }
				}
			}
			return combined.sort((a, b) => b.score - a.score).slice(0, limit);
		},
		listRich(dir, today) {
			const snap = getSnapshot(dir, today);
			return !snap ? [] : [...snap.files.values()].map((file): RichFileEntry => {
				const inactive = snap.inactive.get(file.name);
				const age = !inactive && file.name !== "MEMORY.md" && file.modified ? ageDays(file.modified, snap.today) : null;
				const threshold = age !== null ? staleThreshold(file.name, file.type) : 0;
				const status: RichFileEntry["status"] = inactive ? (inactive.startsWith("expired") ? "expired" : "superseded") : age !== null && age > threshold ? "stale" : "active";
				const statusDetail = inactive ?? (status === "stale" ? `not updated for ${age} days (threshold ${threshold})` : undefined);
				const base = { name: file.name, type: file.type, modified: file.modified, status, description: file.description };
				return statusDetail !== undefined ? { ...base, statusDetail } : base;
			}).sort((a, b) => a.name.localeCompare(b.name));
		},
		invalidate: (dir) => { dir !== undefined ? snapshots.delete(dir) : snapshots.clear(); },
	};
}
