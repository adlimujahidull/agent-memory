import { readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { homeRoot } from "../core/paths.js";
import { loadManifest, loadManifestChecked, manifestPath, saveManifest } from "../core/manifest.js";
import * as antigravity from "../harnesses/antigravity.js";
import * as claudeCode from "../harnesses/claude-code.js";
import * as codex from "../harnesses/codex.js";
import * as opencode from "../harnesses/opencode.js";
import { unwireMcp } from "../mcp/config.js";
const REMOVE_ADAPTERS = [
    { name: "claude-code", remove: claudeCode.remove },
    { name: "codex", remove: codex.remove },
    { name: "opencode", remove: opencode.remove },
    { name: "antigravity", remove: antigravity.remove },
];
/** Top-level entries a recognized agent-memory root may contain. */
const RECOGNIZED_ROOT_ENTRIES = new Set([
    "bin",
    "assets",
    "projects",
    "global",
    "install-manifest.json",
    "debug.log",
    "debug.log.1",
]);
/** Never deleted by --purge-home. Memory homes are NEVER deleted. */
const KEEP = new Set(["install-manifest.json", "projects", "global"]);
/**
 * --purge-home: delete the non-memory entries of the home root
 * (bin/, assets/, debug.log*, strays). install-manifest.json and the ENTIRE
 * projects/ and global/ trees (all memory homes) are kept; memory deletion is
 * refused entirely in v1.
 *
 * Guarded: refuses outright when the root is not a recognized agent-memory root
 * (unexpected top-level entries, or the root is not under the user's home
 * dir), and otherwise requires the explicit --i-know flag after printing what
 * WOULD be deleted. Returns the exit code contribution.
 */
function purgeHome(root, iKnow) {
    let entries;
    try {
        entries = readdirSync(root);
    }
    catch {
        return 0; // no home root — nothing to purge
    }
    const unexpected = entries.filter((n) => !RECOGNIZED_ROOT_ENTRIES.has(n));
    const resolved = resolve(root);
    const home = homedir();
    const underHome = resolved === home || resolved.startsWith(home + sep);
    if (unexpected.length > 0 || !underHome) {
        console.error(`purge-home: refusing — ${root} is not a recognized agent-memory root`);
        if (unexpected.length > 0) {
            console.error(`  unexpected top-level entries: ${unexpected.join(", ")} (allowed: ${[...RECOGNIZED_ROOT_ENTRIES].join(", ")})`);
        }
        if (!underHome) {
            console.error(`  the root is not under your home directory (${home})`);
        }
        console.error("  fix AGENT_MEMORY_HOME or clear the unexpected entries, then re-run");
        return 1;
    }
    const deletable = entries.filter((n) => !KEEP.has(n));
    const kept = entries.filter((n) => KEEP.has(n));
    if (!iKnow) {
        console.log(`purge-home: would remove ${deletable.length > 0 ? deletable.join(", ") : "(nothing)"}`);
        console.log(`purge-home: kept ${kept.length > 0 ? kept.join(", ") : "(nothing)"} + all memory homes under projects/ and global/`);
        console.log("purge-home: re-run with --i-know to actually delete these");
        return 1;
    }
    for (const name of deletable) {
        rmSync(join(root, name), { recursive: true, force: true });
    }
    console.log(`purge-home: removed ${deletable.length > 0 ? deletable.join(", ") : "(nothing else)"}`);
    console.log(`purge-home: kept ${kept.length > 0 ? kept.join(", ") : "(nothing)"} + all memory homes under projects/ and global/`);
    console.log("purge-home: memory deletion is refused in v1 — remove memory homes manually if that is really what you want");
    return 0;
}
/**
 * Unwire installed harnesses. Default list = every key present in the
 * manifest (installed or not); --harnesses filters/overrides. The manifest is
 * retained (records tombstoned with removedAt) — memory homes and bin/ are
 * never deleted (unless --purge-home --i-know, which still keeps all memory
 * homes).
 */
export async function runRemove(opts) {
    const root = homeRoot();
    // A corrupt manifest is the only record of what to unwire: refuse rather than
    // report "nothing to remove" (exit 0) or let an adapter overwrite it.
    const loaded = loadManifestChecked(root);
    if (loaded.status === "corrupt") {
        console.error(`manifest at ${manifestPath(root)} is corrupt — repair or delete it, then re-run remove`);
        return 1;
    }
    const manifest = loaded.status === "ok" ? loaded.manifest : null;
    const names = opts.harnesses?.length ? opts.harnesses : manifest ? Object.keys(manifest.harnesses) : [];
    if (names.length === 0) {
        console.log("nothing to remove — no harnesses in the manifest");
    }
    const unknown = names.filter((n) => !REMOVE_ADAPTERS.some((a) => a.name === n));
    if (unknown.length > 0) {
        console.error(`unknown harness(es): ${unknown.join(", ")} — known: ${REMOVE_ADAPTERS.map((a) => a.name).join(", ")}`);
        return 2;
    }
    for (const name of names) {
        const a = REMOVE_ADAPTERS.find((x) => x.name === name);
        try {
            const r = a.remove({ root });
            for (const line of r.lines)
                console.log(`${name}: ${line}`);
            const mr = unwireMcp(name, root);
            for (const line of mr.lines)
                console.log(`${name}: ${line}`);
        }
        catch (err) {
            console.error(`remove failed while unwiring ${name}: ${err.message}`);
            return 1;
        }
        // Tombstone the record AFTER the adapter has unwired and saved; the
        // record survives (additive removedAt) — the manifest is never deleted.
        const m = loadManifest(root);
        if (m?.harnesses[name]) {
            m.harnesses[name].removedAt = new Date().toISOString();
            saveManifest(root, m);
        }
    }
    if (opts.purgeHome) {
        const rc = purgeHome(root, opts.iKnow === true);
        if (rc !== 0)
            return rc;
    }
    console.log(`memory homes kept under ${root}`);
    return 0;
}
