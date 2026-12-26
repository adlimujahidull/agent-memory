import { createInterface } from "node:readline";
import { debugTrace } from "../core/debug.ts";
import { createPathResolver, type PathResolver } from "../core/paths.ts";
import {
	formatError,
	formatResult,
	JSON_RPC_ERRORS,
	SUPPORTED_PROTOCOL_VERSION,
	type JsonRpcId,
	type JsonRpcRequest,
} from "./protocol.ts";
import { handleToolCall, MCP_TOOLS } from "./tools.ts";

export interface McpServerOptions {
	defaultCwd?: string;
	resolver?: PathResolver;
	version?: string;
	input?: NodeJS.ReadableStream;
	output?: NodeJS.WritableStream;
}

const DEFAULT_VERSION = "0.2.0";

export function createMcpHandler(opts?: {
	defaultCwd?: string;
	resolver?: PathResolver;
	version?: string;
}) {
	const defaultCwd = opts?.defaultCwd ?? process.cwd();
	const resolver = opts?.resolver ?? createPathResolver(30_000);
	const version = opts?.version ?? DEFAULT_VERSION;

	return function handleLine(rawLine: string): string | null {
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawLine);
		} catch {
			return formatError(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error");
		}

		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return formatError(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
		}

		const req = parsed as Partial<JsonRpcRequest>;
		const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
		const id: JsonRpcId = hasId ? (req.id as JsonRpcId) : null;

		if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || !req.method) {
			return hasId ? formatError(id, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request") : null;
		}

		// Notifications (no id) do not receive a JSON-RPC response.
		if (!hasId) {
			return null;
		}

		switch (req.method) {
			case "initialize": {
				const params = (req.params && typeof req.params === "object" ? req.params : {}) as {
					protocolVersion?: unknown;
				};
				const clientVersion = typeof params.protocolVersion === "string" && params.protocolVersion
					? params.protocolVersion
					: SUPPORTED_PROTOCOL_VERSION;
				return formatResult(id, {
					protocolVersion: clientVersion === SUPPORTED_PROTOCOL_VERSION ? clientVersion : SUPPORTED_PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: "agent-memory", version },
				});
			}

			case "ping": {
				return formatResult(id, {});
			}

			case "tools/list": {
				return formatResult(id, { tools: MCP_TOOLS });
			}

			case "tools/call": {
				const params = (req.params && typeof req.params === "object" ? req.params : null) as {
					name?: unknown;
					arguments?: unknown;
				} | null;
				if (!params || typeof params.name !== "string" || !params.name) {
					return formatError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: missing tool name");
				}
				const result = handleToolCall(params.name, params.arguments, { defaultCwd, resolver });
				debugTrace("mcp:tools/call", {
					harness: "mcp",
					note: `${params.name}${result.isError ? " (error)" : ""}`,
				});
				return formatResult(id, result);
			}

			default:
				return formatError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${req.method}`);
		}
	};
}

/** Run the MCP stdio JSON-RPC 2.0 server until stdin closes or a termination signal arrives. */
export async function runMcpServer(opts?: McpServerOptions): Promise<number> {
	const input = opts?.input ?? process.stdin;
	const output = opts?.output ?? process.stdout;
	const handleLine = createMcpHandler({
		defaultCwd: opts?.defaultCwd,
		resolver: opts?.resolver,
		version: opts?.version,
	});

	debugTrace("mcp:start", {
		harness: "mcp",
		cwd: opts?.defaultCwd ?? process.cwd(),
		note: "stdio server started",
	});

	const rl = createInterface({ input, crlfDelay: Infinity });
	await new Promise<void>((resolveDone) => {
		const finish = () => {
			rl.close();
			resolveDone();
		};
		const onSignal = () => finish();
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);

		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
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
