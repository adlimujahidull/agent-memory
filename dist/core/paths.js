import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
/** Claude Code slugifies project paths: every non-alphanumeric char → "-" */
export function slug(cwd) {
    return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}
function safeRealpath(p) {
    try {
        return realpathSync.native(p);
    }
    catch {
        return resolve(p);
    }
}
function canonicalProjectDirViaGit(real) {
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
const GITDIR_LINE_RE = /^gitdir:\s*(.+?)\s*$/;
/**
 * Resolve `cwd` to its canonical project root:
 * 1. Follow symlinks via `realpathSync` (falling back to `resolve` if missing).
 * 2. If `GIT_DIR` is set in the environment, fall back to `git rev-parse`.
 * 3. Otherwise walk up from `real` looking for `.git` in pure JS (zero subprocesses):
 *    - `.git` directory → repo root (`safeRealpath(dir)`).
 *    - `.git` file (`gitdir: <path>`) → resolve `<gitdir>/commondir`; if its
 *      basename is `.git`, return `safeRealpath(dirname(common))` (worktrees),
 *      otherwise return `safeRealpath(dir)` (submodules / separate-git-dir).
 */
export function canonicalProjectDir(cwd) {
    const real = safeRealpath(cwd);
    if (process.env.GIT_DIR) {
        return canonicalProjectDirViaGit(real);
    }
    try {
        if (!statSync(real).isDirectory())
            return real;
    }
    catch {
        return real;
    }
    let cur = real;
    while (true) {
        const dotGit = join(cur, ".git");
        let st = null;
        try {
            st = statSync(dotGit);
        }
        catch {
            st = null;
        }
        if (st) {
            if (st.isDirectory()) {
                return safeRealpath(cur);
            }
            if (st.isFile()) {
                try {
                    const firstLine = readFileSync(dotGit, "utf-8").split(/\r?\n/, 1)[0] ?? "";
                    const m = firstLine.match(GITDIR_LINE_RE);
                    if (m) {
                        const gitdir = resolve(cur, m[1]);
                        try {
                            const commonRaw = readFileSync(join(gitdir, "commondir"), "utf-8").trim();
                            if (commonRaw) {
                                const common = resolve(gitdir, commonRaw);
                                if (basename(common) === ".git") {
                                    return safeRealpath(dirname(common));
                                }
                            }
                        }
                        catch {
                            // No commondir (e.g. submodule or --separate-git-dir)
                        }
                        return safeRealpath(cur);
                    }
                }
                catch {
                    // Unreadable .git file; fall through to walk up
                }
            }
        }
        const parent = dirname(cur);
        if (parent === cur)
            return real;
        cur = parent;
    }
}
export function homeRoot() {
    // resolve() the override: a relative value would bake per-cwd paths into
    // every wired config and silently fragment memory across directories.
    return process.env.AGENT_MEMORY_HOME
        ? resolve(process.env.AGENT_MEMORY_HOME)
        : join(homedir(), ".agent-memory");
}
function rawMemoryHomeFor(cwd) {
    return join(homeRoot(), "projects", slug(cwd), "memory");
}
export function memoryHomeFor(cwd) {
    return join(homeRoot(), "projects", slug(canonicalProjectDir(cwd)), "memory");
}
export function existingMemoryHomeFor(cwd) {
    const dir = memoryHomeFor(cwd);
    if (existsSync(dir))
        return dir;
    // Backwards compatibility with pre-existing non-canonical memory homes.
    const raw = rawMemoryHomeFor(cwd);
    return existsSync(raw) ? raw : null;
}
/**
 * Detect split memory directories where both the canonical repo memory home
 * and a raw symlink/worktree/subdir memory home exist as distinct paths.
 */
export function findSplitMemoryAlias(cwd) {
    const canonical = memoryHomeFor(cwd);
    const raw = rawMemoryHomeFor(cwd);
    if (canonical === raw)
        return null;
    return existsSync(canonical) && existsSync(raw) ? { canonical, raw } : null;
}
export function globalMemoryHome() {
    return join(homeRoot(), "global", "memory");
}
export function existingGlobalMemoryHome() {
    const dir = globalMemoryHome();
    return existsSync(dir) ? dir : null;
}
/**
 * Create a TTL-cached path resolver for long-running processes (e.g. MCP server)
 * so repeated calls for the same `cwd` do not fork `git rev-parse` on every request.
 */
export function createPathResolver(ttlMs = 30_000) {
    const cache = new Map();
    function resolveCanonical(cwd) {
        const now = Date.now();
        const hit = cache.get(cwd);
        if (hit && hit.expiresAt > now)
            return hit.value;
        const value = canonicalProjectDir(cwd);
        cache.set(cwd, { value, expiresAt: now + ttlMs });
        return value;
    }
    function resolveMemoryHome(cwd) {
        return join(homeRoot(), "projects", slug(resolveCanonical(cwd)), "memory");
    }
    function resolveExistingMemoryHome(cwd) {
        const dir = resolveMemoryHome(cwd);
        if (existsSync(dir))
            return dir;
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
export function legacyHomeFor(cwd) {
    return join(homedir(), ".claude", "projects", slug(cwd), "memory");
}
export function findLegacyHomes() {
    const base = join(homedir(), ".claude", "projects");
    try {
        return readdirSync(base)
            .map((s) => join(base, s, "memory"))
            .filter((d) => existsSync(d));
    }
    catch {
        return [];
    }
}
