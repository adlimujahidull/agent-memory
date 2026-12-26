export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: JsonRpcId;
	method: string;
	params?: unknown;
}

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: JsonRpcId;
	result?: unknown;
	error?: JsonRpcErrorObject;
}

export const JSON_RPC_ERRORS = {
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
} as const;

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SUPPORTED_PROTOCOL_VERSION = "2025-06-18";

export function negotiateProtocolVersion(clientVersion: unknown): string {
	if (
		typeof clientVersion === "string" &&
		(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(clientVersion)
	) {
		return clientVersion;
	}
	return SUPPORTED_PROTOCOL_VERSION;
}

export function formatResult(id: JsonRpcId, result: unknown): string {
	const res: JsonRpcResponse = { jsonrpc: "2.0", id, result };
	return JSON.stringify(res);
}

export function formatError(id: JsonRpcId, code: number, message: string, data?: unknown): string {
	const error: JsonRpcErrorObject = data === undefined ? { code, message } : { code, message, data };
	const res: JsonRpcResponse = { jsonrpc: "2.0", id, error };
	return JSON.stringify(res);
}
