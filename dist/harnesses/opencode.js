import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "../core/fsutil.js";
import { instructionText } from "../core/instructions.js";
import { nodeBin } from "../core/nodebin.js";
import { backupIfEdited, backupOnce, isFreshRender, readText, recordFile, stampRendered, withManifestRecord } from "../core/adapter-kit.js";
const HARNESS_KEY = "opencode";
function assetPluginPath() {
    // fileURLToPath (not .pathname): percent-encodes correctly when the repo
    // path contains spaces or other special characters.
    return fileURLToPath(new URL("../../assets/opencode-plugin.ts", import.meta.url));
}
export function detect() {
    return existsSync(join(homedir(), ".config", "opencode"));
}
function pluginsDir() {
    return join(homedir(), ".config", "opencode", "plugins");
}
function pluginPath() {
    return join(pluginsDir(), "agent-memory.ts");
}
/** Superseded plugin files (double-report alongside ours): the hand-installed
 * claude-memory plugin and the pre-rename harness-memory plugin. */
/** The plugin exactly as init writes it for this root (doctor compares against it). */
function pluginSource(root) {
    // the policy bakes the node path into its audit line; keep it out of the staleness hash
    return readFileSync(assetPluginPath(), "utf-8") + root + instructionText(root).replaceAll(nodeBin(), "__NODE_BIN__");
}
export function escapeJsString(val) {
    return val.replace(/\\/g, "\\\\");
}
export function renderPlugin(root) {
    const body = readFileSync(assetPluginPath(), "utf-8")
        .replaceAll("__AGENT_MEMORY_ROOT__", escapeJsString(root))
        .replaceAll("__NODE_BIN__", escapeJsString(nodeBin()))
        .replace('"__MEMORY_POLICY__"', () => JSON.stringify(instructionText(root)));
    return stampRendered(body, "//", pluginSource(root));
}
function legacyPluginPaths() {
    return [join(pluginsDir(), "claude-memory.ts"), join(pluginsDir(), "harness-memory.ts")];
}
// ---------------------------------------------------------------------------
// install / remove / checks
// ---------------------------------------------------------------------------
export function install(o) {
    return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
        // 1. legacy adoption: the hand-installed claude-memory plugin and the
        // pre-rename harness-memory plugin double-report alongside ours. Never
        // delete them: --adopt-legacy moves them aside and records the backup.
        for (const legacy of legacyPluginPaths()) {
            if (!existsSync(legacy))
                continue;
            if (o.adoptLegacy) {
                const backup = `${legacy}.bak-${Date.now()}`;
                renameSync(legacy, backup);
                ctx.record.deleted ??= [];
                ctx.record.deleted.push({ original: legacy, backup });
                ctx.lines.push(`moved legacy plugin aside: ${legacy} → ${backup}`);
            }
            else {
                ctx.lines.push(`legacy plugin found — re-run with --adopt-legacy to move it aside (remove restores it): ${legacy}`);
            }
        }
        // 2. copy the plugin asset (a pre-existing user agent-memory.ts is
        // backed up first and the backup recorded for remove() to restore).
        // The asset is a TEMPLATE: __NODE_BIN__ is baked with the CLI's own
        // node path — runtime process.execPath inside the plugin would be the
        // opencode Bun binary, and a bare "node" is nvm/asdf-fragile.
        const p = pluginPath();
        // __AGENT_MEMORY_ROOT__ bakes the home root the same way (env stays an override).
        const backupPath = backupOnce(ctx, p, "file");
        // Rotated + recorded separately: remove() still restores the original pre-install backupPath.
        backupIfEdited(ctx, p);
        mkdirSync(pluginsDir(), { recursive: true });
        atomicWriteFileSync(p, renderPlugin(o.root));
        recordFile(ctx, p, backupPath);
    });
}
export function remove(o) {
    return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
        // Revert EVERY file recorded by ANY installer version — restore backups
        // where we have them, delete files we created. Iterating the manifest
        // (not the current pluginPath) also reverts pre-rename 0.1.x installs
        // whose manifest recorded .../harness-memory.ts.
        for (const entry of ctx.record.files) {
            if (entry.backupPath && existsSync(entry.backupPath)) {
                copyFileSync(entry.backupPath, entry.path);
                ctx.lines.push(`restored: ${entry.path} (from ${entry.backupPath})`);
            }
            else if (existsSync(entry.path)) {
                rmSync(entry.path, { force: true });
                ctx.lines.push(`removed: ${entry.path}`);
            }
            for (const b of entry.editBackups ?? [])
                rmSync(b, { force: true }); // hand-edit backups from re-init
        }
        // Restore legacy plugins moved aside by --adopt-legacy; keep records whose original path is occupied.
        const kept = [];
        for (const d of ctx.record.deleted ?? []) {
            if (typeof d === "string")
                continue; // pre-backup record: nothing to restore
            if (!existsSync(d.backup)) {
                ctx.lines.push(`warn: backup ${d.backup} is gone — cannot restore ${d.original}`);
            }
            else if (existsSync(d.original)) {
                kept.push(d);
                ctx.lines.push(`warn: ${d.original} is occupied — legacy plugin stays at ${d.backup}`);
            }
            else {
                renameSync(d.backup, d.original);
                ctx.lines.push(`restored: ${d.original} (from ${d.backup})`);
            }
        }
        // Tombstone the harness record so a later reinstall takes FRESH backups
        // instead of trusting stale backupPaths.
        ctx.record.files = [];
        ctx.record.edits = [];
        ctx.record.deleted = kept;
    });
}
export function checks(o) {
    const out = [];
    // opencode-plugin: installed plugin matches a fresh render of the current template
    {
        const p = pluginPath();
        const text = readText(p);
        const ok = text !== null && isFreshRender(text, pluginSource(o.root));
        out.push({ name: "opencode-plugin", ok, detail: text === null ? `${p} missing` : ok ? undefined : `${p} stale, re-run init` });
    }
    // opencode-plugin-dep: the plugin imports tool() from @opencode-ai/plugin at runtime
    // (not types-only). Warn-only: opencode installs it into its config dir on first start.
    {
        const p = join(homedir(), ".config", "opencode", "node_modules", "@opencode-ai", "plugin", "package.json");
        const detail = existsSync(p) ? undefined : "@opencode-ai/plugin not installed yet; start opencode once (or npm i @opencode-ai/plugin in ~/.config/opencode)";
        out.push({ name: "opencode-plugin-dep", ok: true, detail });
    }
    return out;
}
