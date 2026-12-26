import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createPathResolver } from "../src/core/paths.ts";
import { createMcpHandler } from "../src/mcp/server.ts";
import { handleToolCall } from "../src/mcp/tools.ts";

const CLI_DIST = resolve("dist/cli.js");

test("handleToolCall: memory_write, memory_read, memory_context, memory_search, and memory_maintain", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-unit-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-proj-"));
	const ctx = { defaultCwd: project, resolver: createPathResolver(30_000) };

	// Bootstrap via memory_maintain
	const boot = handleToolCall("memory_maintain", { action: "bootstrap" }, ctx);
	assert.equal(boot.isError, undefined);
	assert.match(boot.content[0].text, /Created: MEMORY\.md, NOW\.md/);

	// Write topic with index_line
	const write = handleToolCall("memory_write", {
		file: "deploy.md",
		content: "---\nname: deploy\ndescription: \"Deploy steps\"\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: 2020-01-01\n---\n\n# Deploy\nRun npm run verify-dist before tagging.\n",
		index_line: "- [Deploy](deploy.md) — release checklist. Read when: deploying.",
	}, ctx);
	assert.equal(write.isError, undefined);
	assert.match(write.content[0].text, /Updated MEMORY\.md index/);

	// Global write
	const globalWrite = handleToolCall("memory_write", {
		file: "prefs.md",
		scope: "global",
		content: "---\nname: prefs\ndescription: \"Prefs\"\ntags:\n  - type/user\nmetadata:\n  node_type: memory\n  type: user\n  modified: 2020-01-01\n---\n\n# Prefs\nPrefer concise diffs.\n",
		index_line: "- [Prefs](prefs.md) — user prefs.",
	}, ctx);
	assert.equal(globalWrite.isError, undefined);

	// memory_context includes project + global
	const context = handleToolCall("memory_context", {}, ctx);
	assert.equal(context.isError, undefined);
	assert.match(context.content[0].text, /deploy\.md/);
	assert.match(context.content[0].text, /prefs\.md/);

	// memory_read list & file read
	const list = handleToolCall("memory_read", {}, ctx);
	assert.equal(list.isError, undefined);
	assert.match(list.content[0].text, /deploy\.md/);

	const read = handleToolCall("memory_read", { file: "deploy.md" }, ctx);
	assert.equal(read.isError, undefined);
	assert.match(read.content[0].text, /verify-dist/);

	// Path traversal rejected cleanly
	const badPath = handleToolCall("memory_read", { file: "../secret.md" }, ctx);
	assert.equal(badPath.isError, true);

	// memory_search across project + global
	const search = handleToolCall("memory_search", { query: "verify-dist" }, ctx);
	assert.equal(search.isError, undefined);
	assert.match(search.content[0].text, /deploy\.md \[Deploy\]:/);

	// memory_maintain audit reports healthy
	const audit = handleToolCall("memory_maintain", { action: "audit" }, ctx);
	assert.equal(audit.isError, undefined);
	assert.match(audit.content[0].text, /✓ all healthy/);
});

test("createMcpHandler handles JSON-RPC initialize, notifications, tools/list, and errors", () => {
	const handleLine = createMcpHandler({ defaultCwd: process.cwd() });

	// Invalid JSON -> Parse error
	const parseErr = JSON.parse(handleLine("{bad json")!);
	assert.equal(parseErr.error.code, -32700);

	// Notification (no id) -> null
	assert.equal(handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), null);

	// initialize
	const initRes = JSON.parse(handleLine(JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
	}))!);
	assert.equal(initRes.id, 1);
	assert.equal(initRes.result.serverInfo.name, "agent-memory");
	assert.ok(initRes.result.capabilities.tools);

	// tools/list -> 5 tools
	const listRes = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }))!);
	assert.equal(listRes.result.tools.length, 5);
	assert.deepEqual(
		listRes.result.tools.map((tool: { name: string }) => tool.name),
		["memory_context", "memory_read", "memory_write", "memory_search", "memory_maintain"],
	);

	// Unknown method -> -32601
	const notFound = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "nope/foo" }))!);
	assert.equal(notFound.error.code, -32601);
});

test("CLI mcp --print-config outputs valid mcpServers JSON pointing to bin/cli.js", (t) => {
	const root = mkdtempSync(join(tmpdir(), "am-mcp-cfg-"));
	const res = spawnSync(process.execPath, [CLI_DIST, "mcp", "--print-config"], {
		env: { ...process.env, AGENT_MEMORY_HOME: root },
		encoding: "utf-8",
	});
	assert.equal(res.status, 0);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.mcpServers["agent-memory"].command, process.execPath);
	assert.deepEqual(parsed.mcpServers["agent-memory"].args, [join(root, "bin", "cli.js"), "mcp"]);
	assert.equal(parsed.mcpServers["agent-memory"].env.AGENT_MEMORY_HOME, root);
	t.diagnostic(`printed config for ${root}`);
});

test("e2e: dist/cli.js mcp handles stdio initialize -> tools/list -> tools/call -> EOF", async () => {
	const root = mkdtempSync(join(tmpdir(), "am-mcp-e2e-"));
	const project = mkdtempSync(join(tmpdir(), "am-mcp-e2e-proj-"));

	const child = spawn(process.execPath, [CLI_DIST, "mcp", `--cwd=${project}`], {
		env: { ...process.env, AGENT_MEMORY_HOME: root },
		stdio: ["pipe", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf-8");
	child.stderr.setEncoding("utf-8");
	child.stdout.on("data", (chunk) => { stdout += chunk; });
	child.stderr.on("data", (chunk) => { stderr += chunk; });

	const requests = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		{
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "memory_write",
				arguments: {
					file: "e2e-topic.md",
					content: "---\nname: e2e-topic\ndescription: \"E2E\"\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: 2020-01-01\n---\n\n# E2E\nStdio works.\n",
					index_line: "- [E2E](e2e-topic.md) — stdio e2e.",
				},
			},
		},
		{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_context", arguments: {} } },
		{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_search", arguments: { query: "Stdio works" } } },
		{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "memory_maintain", arguments: { action: "audit" } } },
	];

	for (const req of requests) {
		child.stdin.write(`${JSON.stringify(req)}\n`);
	}
	child.stdin.end();

	const code = await new Promise<number | null>((resolveExit, rejectExit) => {
		child.on("error", rejectExit);
		child.on("close", resolveExit);
	});

	assert.equal(code, 0, `stderr: ${stderr}`);
	assert.equal(stderr, "");

	const responses = stdout.trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(responses.length, 6);
	assert.equal(responses[0].id, 1);
	assert.equal(responses[1].result.tools.length, 5);
	assert.match(responses[2].result.content[0].text, /Wrote e2e-topic\.md/);
	assert.match(responses[3].result.content[0].text, /e2e-topic\.md/);
	assert.match(responses[4].result.content[0].text, /e2e-topic\.md \[E2E\]:/);
	assert.match(responses[5].result.content[0].text, /✓ all healthy/);
});

test("MCP memory_context honors max_chars budget", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-budget-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-budget-proj-"));
	const ctx = { defaultCwd: project, resolver: createPathResolver(30_000) };

	handleToolCall("memory_write", {
		file: "NOW.md",
		content: "---\nname: NOW\nmetadata:\n  modified: 2026-12-26\n---\n# Now\n" + "Active work line.\n".repeat(40),
	}, ctx);

	const capped = handleToolCall("memory_context", { max_chars: 450 }, ctx);
	assert.equal(capped.isError, undefined);
	assert.ok(capped.content[0].text.length <= 450, `got ${capped.content[0].text.length}`);
	assert.match(capped.content[0].text, /truncated to fit context budget/);
});
