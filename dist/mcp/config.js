import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../core/fsutil.js";
import { exciseMarkedBlock, hasDanglingBegin, hasMarkedBlock, markers, upsertMarkedBlock } from "../core/marked.js";
import { nodeBin } from "../core/nodebin.js";
const KEY = "agent-memory";
const CODEX_MARKER = markers("agent-memory-mcp", "hash");
const JSON_TARGETS = {
    antigravity: { rel: [".gemini", "antigravity", "mcp_config.json"], key: "mcpServers" },
    "claude-code": { rel: [".claude.json"], key: "mcpServers" },
    opencode: { rel: [".config", "opencode", "opencode.json"], key: "mcp" },
};
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const readText = (p) => { try {
    return readFileSync(p, "utf-8");
}
catch {
    return null;
} };
const writeIfChanged = (p, cur, next) => {
    if (next === cur)
        return { lines: [`ok: ${p} mcp already up to date`] };
    mkdirSync(dirname(p), { recursive: true });
    atomicWriteFileSync(p, next);
    return { lines: [`edit(mcp): ${p}`] };
};
export const mcpServerEntry = (root) => ({ command: nodeBin(), args: [join(root, "bin", "cli.js"), "mcp"], env: { AGENT_MEMORY_HOME: root } });
export const opencodeMcpEntry = (root) => ({ type: "local", command: [nodeBin(), join(root, "bin", "cli.js"), "mcp"], environment: { AGENT_MEMORY_HOME: root }, enabled: true });
export const printMcpConfig = (root) => ({ mcpServers: { [KEY]: mcpServerEntry(root) } });
export const escapeTomlString = (v) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
const unescapeToml = (v) => v.replace(/\\(["\\nrt])/g, (_, c) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
export const codexMcpBlock = (root) => {
    const e = mcpServerEntry(root);
    return `[mcp_servers.${KEY}]\ncommand = "${escapeTomlString(e.command)}"\nargs = [${e.args.map((a) => `"${escapeTomlString(a)}"`).join(", ")}]\n\n[mcp_servers.${KEY}.env]\nAGENT_MEMORY_HOME = "${escapeTomlString(root)}"`;
};
function readJson(p) {
    const raw = readText(p);
    if (raw === null)
        return existsSync(p) ? { ok: false, err: `cannot read ${p}` } : { ok: true, raw: "", obj: {} };
    if (!raw.trim())
        return { ok: true, raw, obj: {} };
    try {
        const v = JSON.parse(raw);
        return isObj(v) ? { ok: true, raw, obj: v } : { ok: false, err: `${p} top-level JSON is not an object`, notObj: true };
    }
    catch (e) {
        return { ok: false, err: `unparseable ${p}`, raw, parseErr: e.message };
    }
}
function editJson(harness, root) {
    const { rel, key } = JSON_TARGETS[harness];
    const p = join(homedir(), ...rel);
    if (!root && !existsSync(p))
        return { lines: [] };
    const r = readJson(p);
    if (!r.ok)
        return !root && r.notObj ? { lines: [] } : { lines: [`warn: ${r.err} — leaving untouched`] };
    const cur = r.obj[key];
    if (!root) {
        if (!isObj(cur) || !(KEY in cur))
            return { lines: [] };
        const { [KEY]: _, ...rest } = cur;
        const nextObj = Object.keys(rest).length ? { ...r.obj, [key]: rest } : (({ [key]: __, ...o }) => o)(r.obj);
        atomicWriteFileSync(p, `${JSON.stringify(nextObj, null, 2)}\n`);
        return { lines: [`unwired(mcp): ${p}`] };
    }
    if (cur !== undefined && !isObj(cur))
        return { lines: [`warn: ${p} has non-object "${key}" — leaving untouched`] };
    const entry = harness === "opencode" ? opencodeMcpEntry(root) : mcpServerEntry(root);
    return writeIfChanged(p, r.raw, `${JSON.stringify({ ...r.obj, [key]: { ...(cur ?? {}), [KEY]: entry } }, null, 2)}\n`);
}
function checkJson(harness) {
    const { rel, key } = JSON_TARGETS[harness];
    const p = join(homedir(), ...rel);
    if (!existsSync(p))
        return null;
    const fail = (detail) => ({ name: `${harness}-mcp`, ok: false, detail });
    const r = readJson(p);
    if (!r.ok)
        return r.parseErr && r.raw?.includes(`"${KEY}"`) ? fail(`unparseable ${p}: ${r.parseErr}`) : null;
    const c = r.obj[key];
    if (!isObj(c) || !(KEY in c))
        return null;
    const e = c[KEY];
    if (!isObj(e))
        return fail(`invalid "${KEY}" entry in ${p}`);
    const [node, args] = harness === "opencode" ? (Array.isArray(e.command) && e.command.length >= 2 ? [e.command[0], e.command] : [null, null]) : [e.command, e.args];
    if (typeof node !== "string" || !Array.isArray(args))
        return fail(`invalid command/args in ${p}`);
    if (!existsSync(node))
        return fail(`node binary ${node} no longer exists — re-run init --mcp`);
    return args.some((a) => typeof a === "string" && /cli\.js$/.test(a)) && args.includes("mcp") ? { name: `${harness}-mcp`, ok: true } : fail(`command in ${p} does not point to agent-memory mcp`);
}
function editCodex(root) {
    const p = join(homedir(), ".codex", "config.toml");
    if (!root && !existsSync(p))
        return { lines: [] };
    const cur = existsSync(p) ? readText(p) : "";
    if (cur === null)
        return { lines: [`warn: cannot read ${p} — leaving untouched`] };
    if (hasDanglingBegin(cur, CODEX_MARKER))
        return { lines: [`warn: ${p} has dangling ${CODEX_MARKER.begin} without ${CODEX_MARKER.end} — leaving untouched`] };
    if (!root) {
        if (!hasMarkedBlock(cur, CODEX_MARKER))
            return { lines: [] };
        atomicWriteFileSync(p, exciseMarkedBlock(cur, CODEX_MARKER));
        return { lines: [`unwired(mcp): ${p}`] };
    }
    const next = upsertMarkedBlock(cur, CODEX_MARKER, codexMcpBlock(root));
    return writeIfChanged(p, cur, next.endsWith("\n") ? next : `${next}\n`);
}
function checkCodex() {
    const p = join(homedir(), ".codex", "config.toml");
    const cur = readText(p);
    if (cur === null)
        return null;
    const fail = (detail) => ({ name: "codex-mcp", ok: false, detail });
    if (hasDanglingBegin(cur, CODEX_MARKER))
        return fail(`dangling ${CODEX_MARKER.begin} in ${p}`);
    if (!hasMarkedBlock(cur, CODEX_MARKER))
        return null;
    const s = cur.indexOf(CODEX_MARKER.begin);
    const block = cur.slice(s + CODEX_MARKER.begin.length, cur.indexOf(CODEX_MARKER.end, s));
    if (!block.includes(`[mcp_servers.${KEY}]`))
        return fail(`missing [mcp_servers.${KEY}] in ${p}`);
    const m = block.match(/^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m);
    if (!m)
        return fail(`missing command in ${p}`);
    const node = unescapeToml(m[1]);
    return existsSync(node) ? { name: "codex-mcp", ok: true } : fail(`node binary ${node} no longer exists — re-run init --mcp`);
}
export const wireMcp = (h, root) => h === "codex" ? editCodex(root) : JSON_TARGETS[h] ? editJson(h, root) : { lines: [] };
export const unwireMcp = (h, _root) => h === "codex" ? editCodex() : JSON_TARGETS[h] ? editJson(h) : { lines: [] };
export const checkMcp = (h, _root) => h === "codex" ? checkCodex() : JSON_TARGETS[h] ? checkJson(h) : null;
export function previewMcpWiring(harness, root) {
    const j = JSON_TARGETS[harness];
    if (j)
        return `~/${j.rel.join("/")} — upsert ${j.key}["${KEY}"]:\n${JSON.stringify(j.key === "mcp" ? { mcp: { [KEY]: opencodeMcpEntry(root) } } : printMcpConfig(root), null, 2)}`;
    return harness === "codex" ? `~/.codex/config.toml — upsert marked MCP block:\n${CODEX_MARKER.begin}\n${codexMcpBlock(root)}\n${CODEX_MARKER.end}` : null;
}
