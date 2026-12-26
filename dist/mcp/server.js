import { basename } from "node:path";
import { createInterface } from "node:readline";
import { debugTrace } from "../core/debug.js";
import { latestHandoff } from "../core/handoff.js";
import { createPathResolver } from "../core/paths.js";
import { listMemoryFiles, readMemoryFile, resolveMemoryDir } from "../core/store.js";
import { packageVersion } from "../core/version.js";
import { createMcpCache } from "./cache.js";
import { formatError, formatResult, JSON_RPC_ERRORS, negotiateProtocolVersion } from "./protocol.js";
import { handleToolCall, MCP_TOOLS } from "./tools.js";
const SERVER_INSTRUCTIONS = "Persistent markdown memory shared across coding agents. Pass `cwd` (active project directory) on tool calls when running globally. Call `memory_context` at session start, `memory_search` (or `mode: 'recall'` for errors) before re-deriving decisions, and `memory_write` at session end when durable facts or state change.";
const RESOURCE_TEMPLATES = [
    { uriTemplate: "memory://{scope}/{file}", name: "Memory file", description: "Read a project or global memory markdown file.", mimeType: "text/markdown" },
    { uriTemplate: "memory://project/handoffs/{file}", name: "Session handoff", description: "Read a project session handoff markdown file.", mimeType: "text/markdown" },
    { uriTemplate: "memory://project/scratchpad/{file}", name: "Session scratchpad", description: "Read a project failure scratchpad markdown file.", mimeType: "text/markdown" },
];
const CWD_ARG = [{ name: "cwd", description: "Absolute path to the active project directory.", required: false }];
const PROMPT_DEFS = {
    "memory-session-start": {
        description: "Load project and global persistent memory context at the start of a session.",
        text: (cwd) => `Call \`memory_context\` with cwd="${cwd}" to load NOW.md, MEMORY.md, recent handoffs, and global memory. Then read any topic file whose "Read when:" trigger matches the current task.`,
    },
    "memory-session-end": {
        description: "Review session learnings and update NOW.md and topic files before finishing.",
        text: (cwd) => `Review durable facts, user preferences, or state changes from this session for cwd="${cwd}". Update NOW.md and any relevant topic files via \`memory_write\`, then run \`memory_maintain\` with action="audit" to confirm health.`,
    },
    "memory-audit": {
        description: "Audit memory health, check stale/expired topics, and review distill candidates.",
        text: (cwd) => `Run \`memory_maintain\` with action="audit" and action="distill" for cwd="${cwd}". Report any stale, expired, superseded, or unindexed files and propose fixes.`,
    },
};
const PROMPTS = Object.entries(PROMPT_DEFS).map(([name, d]) => ({ name, description: d.description, arguments: CWD_ARG }));
const asObj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
function listResources(defaultCwd, resolver) {
    const out = [];
    const push = (scope, file, description) => out.push({ uri: `memory://${scope}/${file}`, name: `${scope}/${file}`, description, mimeType: "text/markdown" });
    for (const scope of ["project", "global"]) {
        const listed = listMemoryFiles(defaultCwd, scope, { resolver });
        if (!listed)
            continue;
        for (const f of listed.files)
            push(scope, f, `${scope === "project" ? "Project" : "Global"} memory file ${f}`);
        if (scope === "project") {
            const dir = resolveMemoryDir(defaultCwd, "project", { create: false, resolver });
            const latest = dir ? latestHandoff(dir) : null;
            if (latest)
                push("project", `handoffs/${basename(latest.file)}`, `Latest session handoff (${latest.unresolved} unresolved)`);
        }
    }
    return out;
}
export function createMcpHandler(opts) {
    const defaultCwd = opts?.defaultCwd ?? process.cwd();
    const resolver = opts?.resolver ?? createPathResolver(30_000);
    const cache = opts?.cache ?? createMcpCache();
    const version = opts?.version ?? packageVersion();
    const E = JSON_RPC_ERRORS;
    return function handleLine(rawLine) {
        let parsed;
        try {
            parsed = JSON.parse(rawLine);
        }
        catch {
            return formatError(null, E.PARSE_ERROR, "Parse error");
        }
        const req = asObj(parsed);
        if (!req)
            return formatError(null, E.INVALID_REQUEST, "Invalid Request");
        const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
        const id = hasId ? req.id : null;
        if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || !req.method) {
            return hasId ? formatError(id, E.INVALID_REQUEST, "Invalid Request") : null;
        }
        if (!hasId)
            return null;
        const params = asObj(req.params);
        switch (req.method) {
            case "initialize":
                return formatResult(id, {
                    protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
                    capabilities: { tools: {}, resources: {}, prompts: {} },
                    serverInfo: { name: "agent-memory", version },
                    instructions: SERVER_INSTRUCTIONS,
                });
            case "ping": return formatResult(id, {});
            case "tools/list": return formatResult(id, { tools: MCP_TOOLS });
            case "tools/call": {
                if (!params || typeof params.name !== "string" || !params.name) {
                    return formatError(id, E.INVALID_PARAMS, "Invalid params: missing tool name");
                }
                const result = handleToolCall(params.name, params.arguments, { defaultCwd, resolver, cache });
                debugTrace("mcp:tools/call", { harness: "mcp", note: `${params.name}${result.isError ? " (error)" : ""}` });
                return formatResult(id, result);
            }
            case "resources/list": return formatResult(id, { resources: listResources(defaultCwd, resolver) });
            case "resources/templates/list": return formatResult(id, { resourceTemplates: RESOURCE_TEMPLATES });
            case "resources/read": {
                const uri = typeof params?.uri === "string" ? params.uri.trim() : "";
                if (!uri)
                    return formatError(id, E.INVALID_PARAMS, "Invalid params: missing resource uri");
                const match = uri.match(/^memory:\/\/(project|global)\/(.+)$/);
                if (!match)
                    return formatError(id, E.INVALID_PARAMS, `Unsupported resource URI: ${uri}`);
                try {
                    const read = readMemoryFile(defaultCwd, decodeURIComponent(match[2]), match[1], { resolver });
                    if (!read)
                        return formatError(id, E.INVALID_PARAMS, `Resource not found: ${uri}`);
                    return formatResult(id, { contents: [{ uri, mimeType: "text/markdown", text: read.content }] });
                }
                catch (err) {
                    return formatError(id, E.INVALID_PARAMS, err.message);
                }
            }
            case "prompts/list": return formatResult(id, { prompts: PROMPTS });
            case "prompts/get": {
                const name = typeof params?.name === "string" ? params.name : "";
                const def = name ? PROMPT_DEFS[name] : undefined;
                if (!def)
                    return formatError(id, E.INVALID_PARAMS, name ? `Unknown prompt: ${name}` : "Invalid params: missing prompt name");
                const args = asObj(params?.arguments);
                const cwd = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : defaultCwd;
                return formatResult(id, { description: def.description, messages: [{ role: "user", content: { type: "text", text: def.text(cwd) } }] });
            }
            default: return formatError(id, E.METHOD_NOT_FOUND, `Method not found: ${req.method}`);
        }
    };
}
/** Run the MCP stdio JSON-RPC 2.0 server until stdin closes or a termination signal arrives. */
export async function runMcpServer(opts) {
    const handleLine = createMcpHandler(opts);
    const output = opts?.output ?? process.stdout;
    debugTrace("mcp:start", { harness: "mcp", cwd: opts?.defaultCwd ?? process.cwd(), note: "stdio server started" });
    const rl = createInterface({ input: opts?.input ?? process.stdin, crlfDelay: Infinity });
    await new Promise((done) => {
        const finish = () => { rl.close(); done(); };
        process.once("SIGINT", finish);
        process.once("SIGTERM", finish);
        rl.on("line", (line) => {
            const reply = line.trim() ? handleLine(line.trim()) : null;
            if (reply !== null)
                output.write(`${reply}\n`);
        });
        rl.once("close", () => { process.removeListener("SIGINT", finish); process.removeListener("SIGTERM", finish); done(); });
    });
    return 0;
}
