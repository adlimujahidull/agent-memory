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
function gitRevParse(cwd, args) {
    const res = spawnSync("git", ["rev-parse", ...args], { cwd, encoding: "utf-8", timeout: 5000 });
    return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}
function canonicalProjectDirViaGit(real) {
    const common = gitRevParse(real, ["--path-format=absolute", "--git-common-dir"]);
    if (!common)
        return real;
    if (basename(common) === ".git")
        return safeRealpath(dirname(common));
    const top = gitRevParse(real, ["--show-toplevel"]);
    return top ? safeRealpath(top) : real;
}
const GITDIR_LINE_RE = /^gitdir:\s*(.+?)\s*$/;
/** Resolve `cwd` to its canonical project root (symlinks, git worktrees, subdirs) in pure JS, falling back to `git` only when `GIT_DIR` is set. */
export function canonicalProjectDir(cwd) {
    const real = safeRealpath(cwd);
    if (process.env.GIT_DIR)
        return canonicalProjectDirViaGit(real);
    try {
        if (!statSync(real).isDirectory())
            return real;
    }
    catch {
        return real;
    }
    for (let cur = real;; cur = dirname(cur)) {
        const dotGit = join(cur, ".git");
        try {
            const st = statSync(dotGit);
            if (st.isDirectory())
                return safeRealpath(cur);
            if (st.isFile()) {
                const m = (readFileSync(dotGit, "utf-8").split(/\r?\n/, 1)[0] ?? "").match(GITDIR_LINE_RE);
                if (m) {
                    const gitdir = resolve(cur, m[1]);
                    try {
                        const commonRaw = readFileSync(join(gitdir, "commondir"), "utf-8").trim();
                        if (commonRaw) {
                            const common = resolve(gitdir, commonRaw);
                            if (basename(common) === ".git")
                                return safeRealpath(dirname(common));
                        }
                    }
                    catch { }
                    return safeRealpath(cur);
                }
            }
        }
        catch { }
        if (dirname(cur) === cur)
            return real;
    }
}
export function homeRoot() {
    // resolve() prevents relative overrides from fragmenting memory across cwds.
    return process.env.AGENT_MEMORY_HOME ? resolve(process.env.AGENT_MEMORY_HOME) : join(homedir(), ".agent-memory");
}
const rawMemoryHomeFor = (cwd) => join(homeRoot(), "projects", slug(cwd), "memory");
export function memoryHomeFor(cwd) {
    return rawMemoryHomeFor(canonicalProjectDir(cwd));
}
export function existingMemoryHomeFor(cwd) {
    const dir = memoryHomeFor(cwd);
    if (existsSync(dir))
        return dir;
    const raw = rawMemoryHomeFor(cwd);
    return existsSync(raw) ? raw : null;
}
/** Detect split memory dirs where both canonical and raw symlink/worktree/subdir homes exist. */
export function findSplitMemoryAlias(cwd) {
    const canonical = memoryHomeFor(cwd);
    const raw = rawMemoryHomeFor(cwd);
    return canonical !== raw && existsSync(canonical) && existsSync(raw) ? { canonical, raw } : null;
}
export function globalMemoryHome() {
    return join(homeRoot(), "global", "memory");
}
export function existingGlobalMemoryHome() {
    const dir = globalMemoryHome();
    return existsSync(dir) ? dir : null;
}
/** Create a TTL-cached path resolver for long-running processes (e.g. MCP server). */
export function createPathResolver(ttlMs = 30_000) {
    const cache = new Map();
    const resolveCanonical = (cwd) => {
        const now = Date.now();
        const hit = cache.get(cwd);
        if (hit && hit.expiresAt > now)
            return hit.value;
        const value = canonicalProjectDir(cwd);
        cache.set(cwd, { value, expiresAt: now + ttlMs });
        return value;
    };
    const resolveMemoryHome = (cwd) => rawMemoryHomeFor(resolveCanonical(cwd));
    return {
        canonicalProjectDir: resolveCanonical,
        memoryHomeFor: resolveMemoryHome,
        existingMemoryHomeFor(cwd) {
            const dir = resolveMemoryHome(cwd);
            if (existsSync(dir))
                return dir;
            const raw = rawMemoryHomeFor(cwd);
            return existsSync(raw) ? raw : null;
        },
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
        return readdirSync(base).map((s) => join(base, s, "memory")).filter((d) => existsSync(d));
    }
    catch {
        return [];
    }
}
