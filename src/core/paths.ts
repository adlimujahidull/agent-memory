import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Claude Code slugifies project paths: every non-alphanumeric char → "-" */
export function slug(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function safeRealpath(p: string): string {
	try {
		return realpathSync.native(p);
	} catch {
		return resolve(p);
	}
}

/**
 * Resolve `cwd` to its canonical project root:
 * 1. Follow symlinks via `realpathSync` (falling back to `resolve` if missing).
 * 2. If inside a git repository (including a worktree or subdirectory), resolve
 *    to the repository's canonical root via `--git-common-dir` (or
 *    `--show-toplevel` when common-dir does not end in `.git`, e.g. submodules).
 */
export function canonicalProjectDir(cwd: string): string {
	const real = safeRealpath(cwd);
	const commonRes = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
		cwd: real,
		encoding: "utf-8",
		timeout: 5000,
	});
	if (commonRes.status === 0 && commonRes.stdout.trim()) {
		const common = commonRes.stdout.trim();
		if (basename(common) === ".git") {
			return safeRealpath(dirname(common));
		}
		const topRes = spawnSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: real,
			encoding: "utf-8",
			timeout: 5000,
		});
		if (topRes.status === 0 && topRes.stdout.trim()) {
			return safeRealpath(topRes.stdout.trim());
		}
	}
	return real;
}

export function homeRoot(): string {
	// resolve() the override: a relative value would bake per-cwd paths into
	// every wired config and silently fragment memory across directories.
	return process.env.AGENT_MEMORY_HOME
		? resolve(process.env.AGENT_MEMORY_HOME)
		: join(homedir(), ".agent-memory");
}

function rawMemoryHomeFor(cwd: string): string {
	return join(homeRoot(), "projects", slug(cwd), "memory");
}

export function memoryHomeFor(cwd: string): string {
	return join(homeRoot(), "projects", slug(canonicalProjectDir(cwd)), "memory");
}

export function existingMemoryHomeFor(cwd: string): string | null {
	const dir = memoryHomeFor(cwd);
	if (existsSync(dir)) return dir;
	// Backwards compatibility with pre-existing non-canonical memory homes.
	const raw = rawMemoryHomeFor(cwd);
	return existsSync(raw) ? raw : null;
}

/**
 * Detect split memory directories where both the canonical repo memory home
 * and a raw symlink/worktree/subdir memory home exist as distinct paths.
 */
export function findSplitMemoryAlias(cwd: string): { canonical: string; raw: string } | null {
	const canonical = memoryHomeFor(cwd);
	const raw = rawMemoryHomeFor(cwd);
	if (canonical === raw) return null;
	return existsSync(canonical) && existsSync(raw) ? { canonical, raw } : null;
}

export function globalMemoryHome(): string {
	return join(homeRoot(), "global", "memory");
}

export function existingGlobalMemoryHome(): string | null {
	const dir = globalMemoryHome();
	return existsSync(dir) ? dir : null;
}

export interface PathResolver {
	canonicalProjectDir(cwd: string): string;
	memoryHomeFor(cwd: string): string;
	existingMemoryHomeFor(cwd: string): string | null;
	clear(): void;
}

/**
 * Create a TTL-cached path resolver for long-running processes (e.g. MCP server)
 * so repeated calls for the same `cwd` do not fork `git rev-parse` on every request.
 */
export function createPathResolver(ttlMs = 30_000): PathResolver {
	const cache = new Map<string, { value: string; expiresAt: number }>();

	function resolveCanonical(cwd: string): string {
		const now = Date.now();
		const hit = cache.get(cwd);
		if (hit && hit.expiresAt > now) return hit.value;
		const value = canonicalProjectDir(cwd);
		cache.set(cwd, { value, expiresAt: now + ttlMs });
		return value;
	}

	function resolveMemoryHome(cwd: string): string {
		return join(homeRoot(), "projects", slug(resolveCanonical(cwd)), "memory");
	}

	function resolveExistingMemoryHome(cwd: string): string | null {
		const dir = resolveMemoryHome(cwd);
		if (existsSync(dir)) return dir;
		const raw = rawMemoryHomeFor(cwd);
		return existsSync(raw) ? raw : null;
	}

	return {
		canonicalProjectDir: resolveCanonical,
		memoryHomeFor: resolveMemoryHome,
		existingMemoryHomeFor: resolveExistingMemoryHome,
		clear: () => cache.clear(),
	};
}

/** Pre-package location (this machine's convention). */
export function legacyHomeFor(cwd: string): string {
	return join(homedir(), ".claude", "projects", slug(cwd), "memory");
}

export function findLegacyHomes(): string[] {
	const base = join(homedir(), ".claude", "projects");
	try {
		return readdirSync(base)
			.map((s) => join(base, s, "memory"))
			.filter((d) => existsSync(d));
	} catch {
		return [];
	}
}
