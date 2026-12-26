import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseModified } from "./audit.ts";
import { bootstrapMemoryHome } from "./bootstrap.ts";
import { atomicWriteFileSync, withFileLock } from "./fsutil.ts";
import { kickoffPointer } from "./handoff.ts";
import {
	existingGlobalMemoryHome,
	existingMemoryHomeFor,
	globalMemoryHome,
	memoryHomeFor,
	type PathResolver,
} from "./paths.ts";
import { topicFiles } from "./recall.ts";

export type MemoryScope = "project" | "global";

export interface StoreResolver {
	existingMemoryHomeFor(cwd: string): string | null;
	memoryHomeFor(cwd: string): string;
}

const DEFAULT_RESOLVER: StoreResolver = {
	existingMemoryHomeFor,
	memoryHomeFor,
};

export const DEFAULT_CONTEXT_BUDGET_CHARS = 8_000;

export function resolveContextBudget(override?: number): number {
	const v = override ?? Number.parseInt(process.env.AGENT_MEMORY_MAX_CHARS ?? "", 10);
	return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_CONTEXT_BUDGET_CHARS;
}

export interface MemoryContextResult {
	projectDir: string | null;
	globalDir: string | null;
	now: string | null;
	index: string | null;
	kickoff: string | null;
	globalNow: string | null;
	globalIndex: string | null;
	rendered: string;
	budgetChars: number;
	usedChars: number;
	truncated: boolean;
	omittedTopics: number;
}

export interface ListMemoryResult {
	dir: string;
	files: string[];
}

export interface ReadMemoryResult {
	dir: string;
	file: string;
	content: string;
}

export interface WriteMemoryOptions {
	file: string;
	content: string;
	scope?: MemoryScope;
	/** Optional MEMORY.md pointer line, e.g. `- [Title](file.md) — hook. Read when: ...` */
	indexLine?: string;
	/** Default true: stamp/update `metadata.modified` to today's ISO date when frontmatter is present. */
	touchModified?: boolean;
	now?: Date;
	resolver?: StoreResolver | PathResolver;
}

export interface WriteMemoryResult {
	dir: string;
	file: string;
	scope: MemoryScope;
	bytes: number;
	modifiedDate: string | null;
	indexUpdated: boolean;
	bootstrapped: boolean;
	warnings: string[];
}

export interface AppendMemoryOptions {
	file: string;
	content: string;
	scope?: MemoryScope;
	now?: Date;
	resolver?: StoreResolver | PathResolver;
}

const FRONTMATTER_BLOCK_RE = /^(---\r?\n)([\s\S]*?)(\r?\n---)/;
const MODIFIED_LINE_RE = /^([ \t]*modified:[ \t]*).*$/m;
const METADATA_HEADER_RE = /^([ \t]*)metadata:[ \t]*$/m;

function readIfExists(path: string): string | null {
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return null;
	}
}

/** Validate a bare `.md` filename inside a memory directory (no path traversal). */
export function assertSafeFilename(file: string): string {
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
export function resolveMemoryDir(
	cwd: string,
	scope: MemoryScope = "project",
	opts?: { create?: boolean; resolver?: StoreResolver | PathResolver },
): string | null {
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
export function stampFrontmatterModified(content: string, today: string): { content: string; modifiedDate: string | null } {
	const match = content.match(FRONTMATTER_BLOCK_RE);
	if (!match) return { content, modifiedDate: null };

	const [full, open, body, close] = match;
	let nextBody: string;
	if (MODIFIED_LINE_RE.test(body)) {
		nextBody = body.replace(MODIFIED_LINE_RE, `$1${today}`);
	} else if (METADATA_HEADER_RE.test(body)) {
		nextBody = body.replace(METADATA_HEADER_RE, `$1metadata:\n$1  modified: ${today}`);
	} else {
		nextBody = `${body}\nmetadata:\n  modified: ${today}`;
	}

	const updated = `${open}${nextBody}${close}${content.slice(full.length)}`;
	return { content: updated, modifiedDate: today };
}

function upsertMemoryIndex(dir: string, file: string, indexLine: string): boolean {
	const trimmed = indexLine.trim();
	if (!trimmed) return false;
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

const TRUNC_NOTE = "\n… (truncated to fit context budget)";

function fitText(text: string, max: number): [string, boolean] {
	if (text.length <= max) return [text, false];
	const avail = max - TRUNC_NOTE.length;
	if (avail <= 0) return [text.slice(0, Math.max(0, max)), true];
	const slice = text.slice(0, avail);
	const nl = slice.lastIndexOf("\n");
	return [`${(nl > avail * 0.5 ? slice.slice(0, nl) : slice).trimEnd()}${TRUNC_NOTE}`, true];
}

function fitIndex(indexText: string, dir: string, max: number): [string, number, boolean] {
	if (indexText.length <= max) return [indexText, 0, false];
	const lines = indexText.split(/\r?\n/);
	const firstBullet = lines.findIndex((l) => l.trimStart().startsWith("- "));
	if (firstBullet < 0) {
		const [t, tr] = fitText(indexText, max);
		return [t, 0, tr];
	}
	const preamble = lines.slice(0, firstBullet).join("\n").trimEnd();
	const ranked = lines
		.slice(firstBullet)
		.filter((l) => l.trimStart().startsWith("- "))
		.map((line, order) => {
			const file = line.match(/\]\(([^)]+\.md)\)/)?.[1];
			const modified = file ? (parseModified(readIfExists(join(dir, file)) ?? "") ?? "") : "";
			return { line, order, pinned: /keep this file current/i.test(line), modified };
		})
		.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modified.localeCompare(a.modified) || a.order - b.order);

	const note = (n: number) => `\n… (+${n} more topic(s) omitted to fit budget; use agent-memory search or memory_read)`;
	const kept: string[] = [];
	let used = preamble ? preamble.length + 1 : 0;
	for (let i = 0; i < ranked.length; i++) {
		const rem = ranked.length - i - 1;
		const add = (kept.length > 0 || preamble ? 1 : 0) + ranked[i].line.length;
		if (used + add + (rem > 0 ? note(rem).length : 0) > max) break;
		kept.push(ranked[i].line);
		used += add;
	}
	const omitted = ranked.length - kept.length;
	const raw = [preamble, kept.join("\n")].filter(Boolean).join("\n").trimEnd() + (omitted > 0 ? note(omitted) : "");
	const [final, tr] = fitText(raw, max);
	return [final, omitted, tr || omitted > 0];
}

/** Read NOW.md, MEMORY.md, kickoff pointer, and global digest under a strict priority-ranked character budget. */
export function readMemoryContext(
	cwd: string,
	opts?: { scope?: MemoryScope | "both"; now?: Date; maxChars?: number; resolver?: StoreResolver | PathResolver },
): MemoryContextResult {
	const scope = opts?.scope ?? "both";
	const budgetChars = resolveContextBudget(opts?.maxChars);
	const projectDir = scope === "global" ? null : (opts?.resolver ?? DEFAULT_RESOLVER).existingMemoryHomeFor(cwd);
	const globalDir = scope === "project" ? null : existingGlobalMemoryHome();
	const now = projectDir ? readIfExists(join(projectDir, "NOW.md")) : null;
	const index = projectDir ? readIfExists(join(projectDir, "MEMORY.md")) : null;
	const kickoff = projectDir ? kickoffPointer(projectDir, opts?.now ?? new Date()) : null;
	const globalNow = globalDir ? readIfExists(join(globalDir, "NOW.md")) : null;
	const globalIndex = globalDir ? readIfExists(join(globalDir, "MEMORY.md")) : null;

	if (!projectDir && !globalDir) {
		const rendered = "No persistent memory home found for this project or global scope.";
		return { projectDir, globalDir, now, index, kickoff, globalNow, globalIndex, rendered, budgetChars, usedChars: rendered.length, truncated: false, omittedTopics: 0 };
	}

	const projectHeader = projectDir ? `# Project Memory (${projectDir})` : null;
	const globalHeader = globalDir ? `# Global Memory (${globalDir})` : null;
	let remaining = budgetChars - (projectHeader ? projectHeader.length + 2 : 0) - (globalHeader ? globalHeader.length + 2 : 0);
	let truncated = false;
	let omittedTopics = 0;

	const take = (header: string, body: string | null, indexDir?: string): string | null => {
		if (!body) return null;
		const bodyBudget = remaining - header.length - 4;
		if (bodyBudget <= 20) {
			truncated = true;
			if (indexDir) omittedTopics += body.split(/\r?\n/).filter((l) => l.trimStart().startsWith("- ")).length;
			return null;
		}
		let text: string;
		if (indexDir) {
			const [t, omitted, tr] = fitIndex(body.trim(), indexDir, bodyBudget);
			text = t;
			omittedTopics += omitted;
			truncated ||= tr;
		} else {
			const [t, tr] = fitText(body.trim(), bodyBudget);
			text = t;
			truncated ||= tr;
		}
		const block = `${header}\n\n${text}`;
		remaining -= block.length + 2;
		return block;
	};

	// Budget allocation priority: P1 kickoff -> P2 project NOW -> P3 global -> P4 project MEMORY index
	const kickoffBlock = take("## Last-session handoff", kickoff);
	const nowBlock = take("## NOW.md (current state digest)", now);
	const globalNowBlock = take("## Global NOW.md (cross-project digest)", globalNow);
	const globalIndexBlock = take("## Global MEMORY.md (cross-project index)", globalIndex, globalDir ?? undefined);
	const indexBlock = take("## MEMORY.md (memory index)", index, projectDir ?? undefined);

	const parts: string[] = [];
	if (projectHeader) {
		parts.push(projectHeader, ...[kickoffBlock, nowBlock, indexBlock].filter((b): b is string => b !== null));
		if (!now && !index && !kickoff) parts.push("(project memory directory exists but NOW.md and MEMORY.md are empty/missing)");
	}
	if (globalHeader) {
		parts.push(globalHeader, ...[globalNowBlock, globalIndexBlock].filter((b): b is string => b !== null));
		if (!globalNow && !globalIndex) parts.push("(global memory directory exists but NOW.md and MEMORY.md are empty/missing)");
	}

	const rendered = parts.join("\n\n").trimEnd();
	return { projectDir, globalDir, now, index, kickoff, globalNow, globalIndex, rendered, budgetChars, usedChars: rendered.length, truncated, omittedTopics };
}

/** List memory files (`MEMORY.md`, `NOW.md`, and sorted topic files) inside a resolved directory. */
export function listMemoryFilesInDir(dir: string): ListMemoryResult {
	const topics = topicFiles(dir).sort();
	const extra = ["MEMORY.md", "NOW.md"].filter((f) => existsSync(join(dir, f)));
	return { dir, files: [...extra, ...topics] };
}

/** List memory files for a workspace + scope. Returns null if the memory home does not exist. */
export function listMemoryFiles(
	cwd: string,
	scope: MemoryScope = "project",
	opts?: { resolver?: StoreResolver | PathResolver },
): ListMemoryResult | null {
	const dir = resolveMemoryDir(cwd, scope, { create: false, resolver: opts?.resolver });
	if (!dir) return null;
	return listMemoryFilesInDir(dir);
}

/** Read a memory file inside an already-resolved directory. */
export function readMemoryFileInDir(dir: string, file: string): ReadMemoryResult | null {
	const safe = assertSafeFilename(file);
	const content = readIfExists(join(dir, safe));
	if (content === null) return null;
	return { dir, file: safe, content };
}

/** Read a memory file for a workspace + scope. Returns null if memory home or file does not exist. */
export function readMemoryFile(
	cwd: string,
	file: string,
	scope: MemoryScope = "project",
	opts?: { resolver?: StoreResolver | PathResolver },
): ReadMemoryResult | null {
	const safe = assertSafeFilename(file);
	const dir = resolveMemoryDir(cwd, scope, { create: false, resolver: opts?.resolver });
	if (!dir) return null;
	return readMemoryFileInDir(dir, safe);
}

/** Write a memory file inside an already-resolved directory with locking, atomic write, and guardrails. */
export function writeMemoryFileInDir(
	dir: string,
	opts: Omit<WriteMemoryOptions, "resolver">,
): WriteMemoryResult {
	const safe = assertSafeFilename(opts.file);
	const scope: MemoryScope = opts.scope ?? "project";
	const nowDate = opts.now ?? new Date();
	const today = nowDate.toISOString().slice(0, 10);

	let bootstrapped = false;
	if (!existsSync(dir)) {
		if (scope === "project") {
			const res = bootstrapMemoryHome(dir, nowDate);
			bootstrapped = res.created.length > 0;
		} else {
			mkdirSync(dir, { recursive: true });
		}
	}

	let finalContent = opts.content;
	let modifiedDate: string | null = parseModified(finalContent);
	if (opts.touchModified !== false && safe !== "MEMORY.md") {
		const stamped = stampFrontmatterModified(finalContent, today);
		finalContent = stamped.content;
		if (stamped.modifiedDate) modifiedDate = stamped.modifiedDate;
	}

	const filePath = join(dir, safe);
	withFileLock(filePath, () => {
		atomicWriteFileSync(filePath, finalContent);
	});

	let indexUpdated = false;
	if (safe !== "MEMORY.md" && safe !== "NOW.md" && opts.indexLine) {
		indexUpdated = upsertMemoryIndex(dir, safe, opts.indexLine);
	}

	const warnings: string[] = [];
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
export function writeMemoryFile(cwd: string, opts: WriteMemoryOptions): WriteMemoryResult {
	const scope: MemoryScope = opts.scope ?? "project";
	const dir = resolveMemoryDir(cwd, scope, { create: true, resolver: opts.resolver });
	if (!dir) {
		throw new Error(`Unable to resolve memory directory for scope '${scope}'.`);
	}
	return writeMemoryFileInDir(dir, opts);
}

/** Append content to an existing (or new) memory file atomically under a file lock. */
export function appendMemoryFileInDir(
	dir: string,
	opts: Omit<AppendMemoryOptions, "resolver">,
): WriteMemoryResult {
	const safe = assertSafeFilename(opts.file);
	const scope: MemoryScope = opts.scope ?? "project";
	const nowDate = opts.now ?? new Date();
	const today = nowDate.toISOString().slice(0, 10);

	let bootstrapped = false;
	if (!existsSync(dir)) {
		if (scope === "project") {
			const res = bootstrapMemoryHome(dir, nowDate);
			bootstrapped = res.created.length > 0;
		} else {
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
export function appendMemoryFile(cwd: string, opts: AppendMemoryOptions): WriteMemoryResult {
	const scope: MemoryScope = opts.scope ?? "project";
	const dir = resolveMemoryDir(cwd, scope, { create: true, resolver: opts.resolver });
	if (!dir) {
		throw new Error(`Unable to resolve memory directory for scope '${scope}'.`);
	}
	return appendMemoryFileInDir(dir, opts);
}
