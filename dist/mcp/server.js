import { basename } from "node:path";
import { createInterface } from "node:readline";
import { debugTrace } from "../core/debug.js";
import { latestHandoff } from "../core/handoff.js";
import { createPathResolver } from "../core/paths.js";
import { listMemoryFiles, readMemoryFile, resolveMemoryDir, } from "../core/store.js";
import { packageVersion } from "../core/version.js";
import { formatError, formatResult, JSON_RPC_ERRORS, negotiateProtocolVersion, } from "./protocol.js";
import { createMcpCache } from "./cache.js";
import { handleToolCall, MCP_TOOLS } from "./tools.js";
const SERVER_INSTRUCTIONS = [
    "Persistent markdown memory shared across coding agents.",
    "Pass `cwd` (the active project directory) on tool calls when running globally.",
    "Call `memory_context` at session start to load NOW.md, MEMORY.md, recent handoffs, and global memory.",
    "Use `memory_search` (or `mode: 'recall'` for errors) before re-deriving past decisions or debugging known failures.",
    "Update NOW.md and topic files with `memory_write` at session end when durable facts or project state change.",
].join(" ");
const RESOURCE_TEMPLATES = [
    {
        uriTemplate: "memory://{scope}/{file}",
        name: "Memory file",
        description: "Read a project or global memory markdown file (scope: project or global).",
        mimeType: "text/markdown",
    },
    {
        uriTemplate: "memory://project/handoffs/{file}",
        name: "Session handoff",
        description: "Read a session handoff markdown file from project memory.",
        mimeType: "text/markdown",
    },
    {
        uriTemplate: "memory://project/scratchpad/{file}",
        name: "Session scratchpad",
        description: "Read a failure scratchpad markdown file from project memory.",
        mimeType: "text/markdown",
    },
];
const PROMPTS = [
    {
        name: "memory-session-start",
        description: "Load project and global persistent memory context at the start of a session.",
        arguments: [
            { name: "cwd", description: "Absolute path to the active project directory.", required: false },
        ],
    },
    {
        name: "memory-session-end",
        description: "Review session learnings and update NOW.md and topic files before finishing.",
        arguments: [
            { name: "cwd", description: "Absolute path to the active project directory.", required: false },
        ],
    },
    {
        name: "memory-audit",
        description: "Audit memory health, check stale/expired topics, and review distill candidates.",
        arguments: [
            { name: "cwd", description: "Absolute path to the active project directory.", required: false },
        ],
    },
];
function listResources(defaultCwd, resolver) {
    const resources = [];
    const proj = listMemoryFiles(defaultCwd, "project", { resolver });
    if (proj) {
        for (const file of proj.files) {
            resources.push({
                uri: `memory://project/${file}`,
                name: `project/${file}`,
                description: `Project memory file ${file}`,
                mimeType: "text/markdown",
            });
        }
        const projDir = resolveMemoryDir(defaultCwd, "project", { create: false, resolver });
        const latest = projDir ? latestHandoff(projDir) : null;
        if (latest) {
            const hName = basename(latest.file);
            resources.push({
                uri: `memory://project/handoffs/${hName}`,
                name: `project/handoffs/${hName}`,
                description: `Latest session handoff (${latest.unresolved} unresolved)`,
                mimeType: "text/markdown",
            });
        }
    }
    const glob = listMemoryFiles(defaultCwd, "global", { resolver });
    if (glob) {
        for (const file of glob.files) {
            resources.push({
                uri: `memory://global/${file}`,
                name: `global/${file}`,
                description: `Global memory file ${file}`,
                mimeType: "text/markdown",
            });
        }
    }
    return resources;
}
function getPrompt(name, cwd) {
    switch (name) {
        case "memory-session-start":
            return {
                description: PROMPTS[0].description,
                messages: [
                    {
                        role: "user",
                        content: {
                            type: "text",
                            text: `Call \`memory_context\` with cwd="${cwd}" to load NOW.md, MEMORY.md, recent handoffs, and global memory. Then read any topic file whose "Read when:" trigger matches the current task.`,
                        },
                    },
                ],
            };
        case "memory-session-end":
            return {
                description: PROMPTS[1].description,
                messages: [
                    {
                        role: "user",
                        content: {
                            type: "text",
                            text: `Review durable facts, user preferences, or state changes from this session for cwd="${cwd}". Update NOW.md and any relevant topic files via \`memory_write\`, then run \`memory_maintain\` with action="audit" to confirm health.`,
                        },
                    },
                ],
            };
        case "memory-audit":
            return {
                description: PROMPTS[2].description,
                messages: [
                    {
                        role: "user",
                        content: {
                            type: "text",
                            text: `Run \`memory_maintain\` with action="audit" and action="distill" for cwd="${cwd}". Report any stale, expired, superseded, or unindexed files and propose fixes.`,
                        },
                    },
                ],
            };
        default:
            return null;
    }
}
export function createMcpHandler(opts) {
    const defaultCwd = opts?.defaultCwd ?? process.cwd();
    const resolver = opts?.resolver ?? createPathResolver(30_000);
    const cache = opts?.cache ?? createMcpCache();
    const version = opts?.version ?? packageVersion();
    return function handleLine(rawLine) {
        let parsed;
        try {
            parsed = JSON.parse(rawLine);
        }
        catch {
            return formatError(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return formatError(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
        }
        const req = parsed;
        const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
        const id = hasId ? req.id : null;
        if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || !req.method) {
            return hasId ? formatError(id, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request") : null;
        }
        // Notifications (no id) do not receive a JSON-RPC response.
        if (!hasId) {
            return null;
        }
        switch (req.method) {
            case "initialize": {
                const params = (req.params && typeof req.params === "object" ? req.params : {});
                return formatResult(id, {
                    protocolVersion: negotiateProtocolVersion(params.protocolVersion),
                    capabilities: { tools: {}, resources: {}, prompts: {} },
                    serverInfo: { name: "agent-memory", version },
                    instructions: SERVER_INSTRUCTIONS,
                });
            }
            case "ping": {
                return formatResult(id, {});
            }
            case "tools/list": {
                return formatResult(id, { tools: MCP_TOOLS });
            }
            case "tools/call": {
                const params = (req.params && typeof req.params === "object" ? req.params : null);
                if (!params || typeof params.name !== "string" || !params.name) {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: missing tool name");
                }
                const result = handleToolCall(params.name, params.arguments, { defaultCwd, resolver, cache });
                debugTrace("mcp:tools/call", {
                    harness: "mcp",
                    note: `${params.name}${result.isError ? " (error)" : ""}`,
                });
                return formatResult(id, result);
            }
            case "resources/list": {
                return formatResult(id, { resources: listResources(defaultCwd, resolver) });
            }
            case "resources/templates/list": {
                return formatResult(id, { resourceTemplates: RESOURCE_TEMPLATES });
            }
            case "resources/read": {
                const params = (req.params && typeof req.params === "object" ? req.params : null);
                if (!params || typeof params.uri !== "string" || !params.uri.trim()) {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: missing resource uri");
                }
                const uri = params.uri.trim();
                const match = uri.match(/^memory:\/\/(project|global)\/(.+)$/);
                if (!match) {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unsupported resource URI: ${uri}`);
                }
                const scope = match[1];
                let relPath;
                try {
                    relPath = decodeURIComponent(match[2]);
                }
                catch {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Malformed resource URI: ${uri}`);
                }
                try {
                    const read = readMemoryFile(defaultCwd, relPath, scope, { resolver });
                    if (!read) {
                        return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Resource not found: ${uri}`);
                    }
                    return formatResult(id, {
                        contents: [{ uri, mimeType: "text/markdown", text: read.content }],
                    });
                }
                catch (err) {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, err.message);
                }
            }
            case "prompts/list": {
                return formatResult(id, { prompts: PROMPTS });
            }
            case "prompts/get": {
                const params = (req.params && typeof req.params === "object" ? req.params : null);
                if (!params || typeof params.name !== "string" || !params.name) {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: missing prompt name");
                }
                const argCwd = params.arguments && typeof params.arguments === "object" && typeof params.arguments.cwd === "string" && params.arguments.cwd.trim()
                    ? params.arguments.cwd.trim()
                    : defaultCwd;
                const prompt = getPrompt(params.name, argCwd);
                if (!prompt) {
                    return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown prompt: ${params.name}`);
                }
                return formatResult(id, prompt);
            }
            default:
                return formatError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${req.method}`);
        }
    };
}
/** Run the MCP stdio JSON-RPC 2.0 server until stdin closes or a termination signal arrives. */
export async function runMcpServer(opts) {
    const input = opts?.input ?? process.stdin;
    const output = opts?.output ?? process.stdout;
    const handleLine = createMcpHandler({
        defaultCwd: opts?.defaultCwd,
        resolver: opts?.resolver,
        cache: opts?.cache,
        version: opts?.version,
    });
    debugTrace("mcp:start", {
        harness: "mcp",
        cwd: opts?.defaultCwd ?? process.cwd(),
        note: "stdio server started",
    });
    const rl = createInterface({ input, crlfDelay: Infinity });
    await new Promise((resolveDone) => {
        const finish = () => {
            rl.close();
            resolveDone();
        };
        const onSignal = () => finish();
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed)
                return;
            const reply = handleLine(trimmed);
            if (reply !== null) {
                output.write(`${reply}\n`);
            }
        });
        rl.once("close", () => {
            process.removeListener("SIGINT", onSignal);
            process.removeListener("SIGTERM", onSignal);
            resolveDone();
        });
    });
    return 0;
}
