export const JSON_RPC_ERRORS = {
    PARSE_ERROR: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL_ERROR: -32603,
};
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const SUPPORTED_PROTOCOL_VERSION = "2025-06-18";
export function negotiateProtocolVersion(clientVersion) {
    if (typeof clientVersion === "string" &&
        SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)) {
        return clientVersion;
    }
    return SUPPORTED_PROTOCOL_VERSION;
}
export function formatResult(id, result) {
    const res = { jsonrpc: "2.0", id, result };
    return JSON.stringify(res);
}
export function formatError(id, code, message, data) {
    const error = data === undefined ? { code, message } : { code, message, data };
    const res = { jsonrpc: "2.0", id, error };
    return JSON.stringify(res);
}
