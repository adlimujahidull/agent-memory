import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../core/fsutil.js";
import { exciseMarkedBlock, hasDanglingBegin, hasMarkedBlock, markers, upsertMarkedBlock } from "../core/marked.js";
import { nodeBin } from "../core/nodebin.js";
const SERVER_KEY = "agent-memory";
const CODEX_MCP_MARKER = markers("agent-memory-mcp", "hash");
export function mcpServerEntry(root) {
    return {
        command: nodeBin(),
        args: [join(root, "bin", "cli.js"), "mcp"],
        env: { AGENT_MEMORY_HOME: root },
    };
}
export function opencodeMcpEntry(root) {
    return {
        type: "local",
        command: [nodeBin(), join(root, "bin", "cli.js"), "mcp"],
        environment: { AGENT_MEMORY_HOME: root },
        enabled: true,
    };
}
export function printMcpConfig(root) {
    return {
        mcpServers: {
            [SERVER_KEY]: mcpServerEntry(root),
        },
    };
}
export function escapeTomlString(value) {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
}
function unescapeTomlString(value) {
    return value.replace(/\\(["\\nrt])/g, (_, ch) => {
        if (ch === "n")
            return "\n";
        if (ch === "r")
            return "\r";
        if (ch === "t")
            return "\t";
        return ch;
    });
}
export function codexMcpBlock(root) {
    const entry = mcpServerEntry(root);
    const argsToml = entry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
    return [
        `[mcp_servers.${SERVER_KEY}]`,
        `command = "${escapeTomlString(entry.command)}"`,
        `args = [${argsToml}]`,
        "",
        `[mcp_servers.${SERVER_KEY}.env]`,
        `AGENT_MEMORY_HOME = "${escapeTomlString(root)}"`,
    ].join("\n");
}
function configPathFor(harness) {
    const home = homedir();
    switch (harness) {
        case "antigravity":
            return join(home, ".gemini", "antigravity", "mcp_config.json");
        case "claude-code":
            return join(home, ".claude.json");
        case "codex":
            return join(home, ".codex", "config.toml");
        case "opencode":
            return join(home, ".config", "opencode", "opencode.json");
        default:
            return null;
    }
}
function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
function readOptionalText(p) {
    if (!existsSync(p))
        return null;
    try {
        return readFileSync(p, "utf-8");
    }
    catch {
        return null;
    }
}
function wireJsonMcp(p, containerKey, entry) {
    let current = "";
    let obj = {};
    if (existsSync(p)) {
        const raw = readOptionalText(p);
        if (raw === null)
            return { lines: [`warn: cannot read ${p} — leaving untouched`] };
        current = raw;
        if (raw.trim() !== "") {
            let parsed;
            try {
                parsed = JSON.parse(raw);
            }
            catch {
                return { lines: [`warn: unparseable ${p} — leaving untouched`] };
            }
            if (!isPlainObject(parsed)) {
                return { lines: [`warn: ${p} top-level JSON is not an object — leaving untouched`] };
            }
            obj = parsed;
        }
    }
    const existingContainer = obj[containerKey];
    if (existingContainer !== undefined && !isPlainObject(existingContainer)) {
        return { lines: [`warn: ${p} has non-object "${containerKey}" — leaving untouched`] };
    }
    const nextContainer = {
        ...(existingContainer ?? {}),
        [SERVER_KEY]: entry,
    };
    const nextObj = {
        ...obj,
        [containerKey]: nextContainer,
    };
    const next = JSON.stringify(nextObj, null, 2) + "\n";
    if (next === current) {
        return { lines: [`ok: ${p} mcp already up to date`] };
    }
    mkdirSync(dirname(p), { recursive: true });
    atomicWriteFileSync(p, next);
    return { lines: [`edit(mcp): ${p}`] };
}
function unwireJsonMcp(p, containerKey) {
    if (!existsSync(p))
        return { lines: [] };
    const raw = readOptionalText(p);
    if (raw === null)
        return { lines: [`warn: cannot read ${p} — leaving untouched`] };
    if (raw.trim() === "")
        return { lines: [] };
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return { lines: [`warn: unparseable ${p} — leaving untouched`] };
    }
    if (!isPlainObject(parsed))
        return { lines: [] };
    const container = parsed[containerKey];
    if (!isPlainObject(container) || !(SERVER_KEY in container))
        return { lines: [] };
    const nextContainer = { ...container };
    delete nextContainer[SERVER_KEY];
    const nextObj = { ...parsed };
    if (Object.keys(nextContainer).length === 0) {
        delete nextObj[containerKey];
    }
    else {
        nextObj[containerKey] = nextContainer;
    }
    atomicWriteFileSync(p, JSON.stringify(nextObj, null, 2) + "\n");
    return { lines: [`unwired(mcp): ${p}`] };
}
function checkJsonMcp(harness, p, containerKey) {
    if (!existsSync(p))
        return null;
    const raw = readOptionalText(p);
    if (raw === null)
        return null;
    if (raw.trim() === "")
        return null;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (err) {
        if (raw.includes(`"${SERVER_KEY}"`)) {
            return { name: `${harness}-mcp`, ok: false, detail: `unparseable ${p}: ${err.message}` };
        }
        return null;
    }
    if (!isPlainObject(parsed))
        return null;
    const container = parsed[containerKey];
    if (!isPlainObject(container) || !(SERVER_KEY in container))
        return null;
    const entry = container[SERVER_KEY];
    if (!isPlainObject(entry)) {
        return { name: `${harness}-mcp`, ok: false, detail: `invalid "${SERVER_KEY}" entry in ${p}` };
    }
    if (harness === "opencode") {
        const cmd = entry.command;
        if (!Array.isArray(cmd) || typeof cmd[0] !== "string" || cmd.length < 2) {
            return { name: `${harness}-mcp`, ok: false, detail: `invalid command array in ${p}` };
        }
        const node = cmd[0];
        if (!existsSync(node)) {
            return { name: `${harness}-mcp`, ok: false, detail: `node binary ${node} no longer exists — re-run init --mcp` };
        }
        if (!cmd.some((a) => typeof a === "string" && /cli\.js$/.test(a)) || !cmd.includes("mcp")) {
            return { name: `${harness}-mcp`, ok: false, detail: `command in ${p} does not point to agent-memory mcp` };
        }
        return { name: `${harness}-mcp`, ok: true };
    }
    const node = entry.command;
    const args = entry.args;
    if (typeof node !== "string" || !Array.isArray(args)) {
        return { name: `${harness}-mcp`, ok: false, detail: `invalid command/args in ${p}` };
    }
    if (!existsSync(node)) {
        return { name: `${harness}-mcp`, ok: false, detail: `node binary ${node} no longer exists — re-run init --mcp` };
    }
    if (!args.some((a) => typeof a === "string" && /cli\.js$/.test(a)) || !args.includes("mcp")) {
        return { name: `${harness}-mcp`, ok: false, detail: `args in ${p} do not point to agent-memory mcp` };
    }
    return { name: `${harness}-mcp`, ok: true };
}
function wireCodexMcp(p, root) {
    const current = existsSync(p) ? readOptionalText(p) : "";
    if (current === null)
        return { lines: [`warn: cannot read ${p} — leaving untouched`] };
    if (hasDanglingBegin(current, CODEX_MCP_MARKER)) {
        return { lines: [`warn: ${p} has dangling ${CODEX_MCP_MARKER.begin} without ${CODEX_MCP_MARKER.end} — leaving untouched`] };
    }
    const block = codexMcpBlock(root);
    if (hasMarkedBlock(current, CODEX_MCP_MARKER)) {
        const start = current.indexOf(CODEX_MCP_MARKER.begin);
        const end = current.indexOf(CODEX_MCP_MARKER.end, start);
        if (current.slice(start + CODEX_MCP_MARKER.begin.length, end).trim() === block.trim()) {
            return { lines: [`ok: ${p} mcp already up to date`] };
        }
    }
    let next = upsertMarkedBlock(current, CODEX_MCP_MARKER, block);
    if (!next.endsWith("\n"))
        next += "\n";
    if (next === current) {
        return { lines: [`ok: ${p} mcp already up to date`] };
    }
    mkdirSync(dirname(p), { recursive: true });
    atomicWriteFileSync(p, next);
    return { lines: [`edit(mcp): ${p}`] };
}
function unwireCodexMcp(p) {
    if (!existsSync(p))
        return { lines: [] };
    const current = readOptionalText(p);
    if (current === null)
        return { lines: [`warn: cannot read ${p} — leaving untouched`] };
    if (hasDanglingBegin(current, CODEX_MCP_MARKER)) {
        return { lines: [`warn: ${p} has dangling ${CODEX_MCP_MARKER.begin} without ${CODEX_MCP_MARKER.end} — leaving untouched`] };
    }
    if (!hasMarkedBlock(current, CODEX_MCP_MARKER))
        return { lines: [] };
    const next = exciseMarkedBlock(current, CODEX_MCP_MARKER);
    atomicWriteFileSync(p, next);
    return { lines: [`unwired(mcp): ${p}`] };
}
function checkCodexMcp(p) {
    if (!existsSync(p))
        return null;
    const current = readOptionalText(p);
    if (current === null)
        return null;
    if (hasDanglingBegin(current, CODEX_MCP_MARKER)) {
        return { name: "codex-mcp", ok: false, detail: `dangling ${CODEX_MCP_MARKER.begin} in ${p}` };
    }
    if (!hasMarkedBlock(current, CODEX_MCP_MARKER))
        return null;
    const start = current.indexOf(CODEX_MCP_MARKER.begin);
    const end = current.indexOf(CODEX_MCP_MARKER.end, start);
    const block = current.slice(start + CODEX_MCP_MARKER.begin.length, end);
    if (!block.includes(`[mcp_servers.${SERVER_KEY}]`)) {
        return { name: "codex-mcp", ok: false, detail: `missing [mcp_servers.${SERVER_KEY}] in ${p}` };
    }
    const cmdMatch = block.match(/^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m);
    if (!cmdMatch) {
        return { name: "codex-mcp", ok: false, detail: `missing command in ${p}` };
    }
    const node = unescapeTomlString(cmdMatch[1]);
    if (!existsSync(node)) {
        return { name: "codex-mcp", ok: false, detail: `node binary ${node} no longer exists — re-run init --mcp` };
    }
    return { name: "codex-mcp", ok: true };
}
export function wireMcp(harness, root) {
    const p = configPathFor(harness);
    if (!p)
        return { lines: [] };
    switch (harness) {
        case "antigravity":
        case "claude-code":
            return wireJsonMcp(p, "mcpServers", mcpServerEntry(root));
        case "opencode":
            return wireJsonMcp(p, "mcp", opencodeMcpEntry(root));
        case "codex":
            return wireCodexMcp(p, root);
        default:
            return { lines: [] };
    }
}
export function unwireMcp(harness, root) {
    void root;
    const p = configPathFor(harness);
    if (!p)
        return { lines: [] };
    switch (harness) {
        case "antigravity":
        case "claude-code":
            return unwireJsonMcp(p, "mcpServers");
        case "opencode":
            return unwireJsonMcp(p, "mcp");
        case "codex":
            return unwireCodexMcp(p);
        default:
            return { lines: [] };
    }
}
export function checkMcp(harness, root) {
    void root;
    const p = configPathFor(harness);
    if (!p)
        return null;
    switch (harness) {
        case "antigravity":
        case "claude-code":
            return checkJsonMcp(harness, p, "mcpServers");
        case "opencode":
            return checkJsonMcp(harness, p, "mcp");
        case "codex":
            return checkCodexMcp(p);
        default:
            return null;
    }
}
export function previewMcpWiring(harness, root) {
    switch (harness) {
        case "antigravity":
            return `~/.gemini/antigravity/mcp_config.json — upsert mcpServers["agent-memory"]:\n${JSON.stringify(printMcpConfig(root), null, 2)}`;
        case "claude-code":
            return `~/.claude.json — upsert mcpServers["agent-memory"]:\n${JSON.stringify(printMcpConfig(root), null, 2)}`;
        case "codex":
            return `~/.codex/config.toml — upsert marked MCP block:\n${CODEX_MCP_MARKER.begin}\n${codexMcpBlock(root)}\n${CODEX_MCP_MARKER.end}`;
        case "opencode":
            return `~/.config/opencode/opencode.json — upsert mcp["agent-memory"]:\n${JSON.stringify({ mcp: { [SERVER_KEY]: opencodeMcpEntry(root) } }, null, 2)}`;
        default:
            return null;
    }
}
