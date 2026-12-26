import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debugLogPath, debugTrace, isDebugEnabled, readDebugTail } from "../src/core/debug.ts";

const ORIG_HOME = process.env.AGENT_MEMORY_HOME;
const ORIG_DEBUG = process.env.AGENT_MEMORY_DEBUG;

afterEach(() => {
	if (ORIG_HOME === undefined) delete process.env.AGENT_MEMORY_HOME;
	else process.env.AGENT_MEMORY_HOME = ORIG_HOME;
	if (ORIG_DEBUG === undefined) delete process.env.AGENT_MEMORY_DEBUG;
	else process.env.AGENT_MEMORY_DEBUG = ORIG_DEBUG;
});

test("isDebugEnabled is true only when AGENT_MEMORY_DEBUG === '1'", () => {
	delete process.env.AGENT_MEMORY_DEBUG;
	assert.equal(isDebugEnabled(), false);
	process.env.AGENT_MEMORY_DEBUG = "0";
	assert.equal(isDebugEnabled(), false);
	process.env.AGENT_MEMORY_DEBUG = "true";
	assert.equal(isDebugEnabled(), false);
	process.env.AGENT_MEMORY_DEBUG = "1";
	assert.equal(isDebugEnabled(), true);
});

test("debugLogPath resolves to debug.log inside homeRoot()", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-path-"));
	process.env.AGENT_MEMORY_HOME = root;
	assert.equal(debugLogPath(), join(root, "debug.log"));
});

test("debugTrace performs zero FS I/O when AGENT_MEMORY_DEBUG is unset or '0'", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-off-"));
	const uncreatedHome = join(root, "never-created");
	process.env.AGENT_MEMORY_HOME = uncreatedHome;

	delete process.env.AGENT_MEMORY_DEBUG;
	debugTrace("capture", { harness: "claude-code", note: "should not write" });
	assert.equal(existsSync(uncreatedHome), false);
	assert.equal(existsSync(debugLogPath()), false);

	process.env.AGENT_MEMORY_DEBUG = "0";
	debugTrace("handoff", { harness: "antigravity", note: "still disabled" });
	assert.equal(existsSync(uncreatedHome), false);
	assert.equal(existsSync(debugLogPath()), false);
});

test("debugTrace writes valid JSONL, redacts secrets, and truncates strings <= 500 chars", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-on-"));
	process.env.AGENT_MEMORY_HOME = root;
	process.env.AGENT_MEMORY_DEBUG = "1";

	debugTrace("capture", {
		harness: "claude-code",
		keys: ["session_id", "tool_name", "tool_response"],
		cwd: "/tmp/proj token=cwdsecret123",
		mapped: {
			command: "curl -H 'Bearer bearerSecret999' https://example.com",
			outputTail: "failed sk-proj-secretKey123456789 " + "A".repeat(700),
			token: "raw-secret-value",
			exitCode: 1,
		},
		note: "sk-live123456789 Bearer headerSecret token=inlineTok " + "B".repeat(700),
	});

	const raw = readFileSync(debugLogPath(), "utf-8");
	const lines = raw.trim().split("\n");
	assert.equal(lines.length, 1);

	const parsed = JSON.parse(lines[0]) as {
		ts: string;
		event: string;
		harness: string;
		keys: string[];
		cwd: string;
		mapped: { command: string; outputTail: string; token: string; exitCode: number };
		note: string;
	};

	assert.ok(!Number.isNaN(Date.parse(parsed.ts)));
	assert.equal(parsed.event, "capture");
	assert.equal(parsed.harness, "claude-code");
	assert.deepEqual(parsed.keys, ["session_id", "tool_name", "tool_response"]);

	for (const leak of ["cwdsecret123", "bearerSecret999", "sk-proj-secretKey123456789", "raw-secret-value", "sk-live123456789", "headerSecret", "inlineTok"]) {
		assert.ok(!raw.includes(leak), `secret leaked into debug.log: ${leak}`);
	}
	assert.equal(parsed.mapped.token, "<redacted>");
	assert.equal(parsed.mapped.exitCode, 1);
	assert.ok(parsed.mapped.outputTail.length <= 500);
	assert.ok(parsed.note.length <= 500);
});

test("debugTrace rotates debug.log to debug.log.1 when size >= 512KB", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-rot-"));
	process.env.AGENT_MEMORY_HOME = root;
	process.env.AGENT_MEMORY_DEBUG = "1";

	const logFile = debugLogPath();
	writeFileSync(logFile, "x".repeat(512 * 1024), "utf-8");

	debugTrace("handoff", { harness: "antigravity", note: "after-rotate" });

	const rotated = `${logFile}.1`;
	assert.equal(existsSync(rotated), true);
	assert.equal(readFileSync(rotated, "utf-8").length, 512 * 1024);

	const lines = readFileSync(logFile, "utf-8").trim().split("\n");
	assert.equal(lines.length, 1);
	const entry = JSON.parse(lines[0]) as { event: string; note: string };
	assert.equal(entry.event, "handoff");
	assert.equal(entry.note, "after-rotate");
});

test("debugTrace is fail-open when debug.log path is not writable", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-fail-"));
	process.env.AGENT_MEMORY_HOME = root;
	process.env.AGENT_MEMORY_DEBUG = "1";

	// A directory at debug.log forces statSync/appendFileSync failure (EISDIR).
	mkdirSync(debugLogPath(), { recursive: true });
	assert.doesNotThrow(() => {
		debugTrace("capture", { note: "must not throw" });
	});
});

test("readDebugTail returns [] when missing or <=0, and last N lines when present", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-tail-"));
	process.env.AGENT_MEMORY_HOME = root;
	assert.deepEqual(readDebugTail(), []);

	process.env.AGENT_MEMORY_DEBUG = "1";
	for (let i = 1; i <= 5; i++) {
		debugTrace(`ev-${i}`, { note: `n-${i}` });
	}

	assert.deepEqual(readDebugTail(0), []);
	assert.deepEqual(readDebugTail(-3), []);

	const all = readDebugTail();
	assert.equal(all.length, 5);

	const last2 = readDebugTail(2);
	assert.equal(last2.length, 2);
	assert.equal((JSON.parse(last2[0]) as { event: string }).event, "ev-4");
	assert.equal((JSON.parse(last2[1]) as { event: string }).event, "ev-5");
});

test("debugTrace redacts extended sensitive key variants and non-string sensitive values", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-keys-"));
	process.env.AGENT_MEMORY_HOME = root;
	process.env.AGENT_MEMORY_DEBUG = "1";

	debugTrace("capture", {
		mapped: {
			access_token: "acc-123",
			clientSecret: "sec-456",
			apiKey: "key-789",
			auth: { nested: "secret-obj" },
			author: "safe-author-name",
		},
	});

	const raw = readFileSync(debugLogPath(), "utf-8");
	for (const leak of ["acc-123", "sec-456", "key-789", "secret-obj"]) {
		assert.ok(!raw.includes(leak), `secret leaked: ${leak}`);
	}
	const entry = JSON.parse(raw.trim()) as { mapped: Record<string, unknown> };
	assert.equal(entry.mapped.access_token, "<redacted>");
	assert.equal(entry.mapped.clientSecret, "<redacted>");
	assert.equal(entry.mapped.apiKey, "<redacted>");
	assert.equal(entry.mapped.auth, "<redacted>");
	assert.equal(entry.mapped.author, "safe-author-name");
});

test("debugTrace sanitizes deeply nested sensitive keys, Error objects, bigints, arrays, and circular refs", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-nested-"));
	process.env.AGENT_MEMORY_HOME = root;
	process.env.AGENT_MEMORY_DEBUG = "1";

	const circular: Record<string, unknown> = { ok: "yes" };
	circular.self = circular;

	debugTrace("capture", {
		mapped: {
			nested: {
				deep: {
					access_token: "deep-acc-secret",
					clientSecret: "deep-client-secret",
					apiKey: "deep-api-key",
					safe: "visible",
				},
			},
			err: new Error("boom token=errSecret99"),
			big: 42n,
			arr: ["ok", "Bearer arrSecret88"],
			circ: circular,
		},
	});

	const raw = readFileSync(debugLogPath(), "utf-8");
	for (const leak of ["deep-acc-secret", "deep-client-secret", "deep-api-key", "errSecret99", "arrSecret88"]) {
		assert.ok(!raw.includes(leak), `secret leaked: ${leak}`);
	}
	const entry = JSON.parse(raw.trim()) as {
		mapped: {
			nested: { deep: Record<string, unknown> };
			err: { name: string; message: string };
			big: string;
			arr: string[];
			circ: { ok: string; self: string };
		};
	};
	assert.equal(entry.mapped.nested.deep.access_token, "<redacted>");
	assert.equal(entry.mapped.nested.deep.clientSecret, "<redacted>");
	assert.equal(entry.mapped.nested.deep.apiKey, "<redacted>");
	assert.equal(entry.mapped.nested.deep.safe, "visible");
	assert.equal(entry.mapped.err.name, "Error");
	assert.match(entry.mapped.err.message, /token=<redacted>/);
	assert.equal(entry.mapped.big, "42");
	assert.equal(entry.mapped.arr[1], "Bearer <redacted>");
	assert.equal(entry.mapped.circ.self, "[circular]");
});

test("readDebugTail handles NaN, Infinity, fractional counts, and CRLF line endings", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-dbg-crlf-"));
	process.env.AGENT_MEMORY_HOME = root;
	writeFileSync(debugLogPath(), '{"event":"a"}\r\n\r\n{"event":"b"}\r\n{"event":"c"}\r\n', "utf-8");

	assert.deepEqual(readDebugTail(Number.NaN), []);
	assert.deepEqual(readDebugTail(Number.POSITIVE_INFINITY), []);
	const tail1 = readDebugTail(1.9);
	assert.equal(tail1.length, 1);
	assert.equal((JSON.parse(tail1[0]) as { event: string }).event, "c");
	assert.equal(readDebugTail(10).length, 3);
});
