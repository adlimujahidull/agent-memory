import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createPathResolver } from "../src/core/paths.ts";
import { appendFailure, markResolved } from "../src/core/scratchpad.ts";
import { assertSafeReadPath, deleteMemoryFile, listSubdirFiles, readMemoryFile } from "../src/core/store.ts";
import { packageVersion } from "../src/core/version.ts";
import { SUPPORTED_PROTOCOL_VERSION, negotiateProtocolVersion } from "../src/mcp/protocol.ts";
import { createMcpHandler } from "../src/mcp/server.ts";
import { handleToolCall, type McpSearchCache } from "../src/mcp/tools.ts";

const CLI_DIST = resolve("dist/cli.js");

test("packageVersion reads package.json version", () => {
	assert.match(packageVersion(), /^\d+\.\d+\.\d+/);
});

test("protocol version negotiation supports 2025-06-18, 2025-03-26, 2024-11-05", () => {
	assert.equal(SUPPORTED_PROTOCOL_VERSION, "2025-06-18");
	assert.equal(negotiateProtocolVersion("2025-06-18"), "2025-06-18");
	assert.equal(negotiateProtocolVersion("2025-03-26"), "2025-03-26");
	assert.equal(negotiateProtocolVersion("2024-11-05"), "2024-11-05");
	assert.equal(negotiateProtocolVersion("2099-01-01"), "2025-06-18");
	assert.equal(negotiateProtocolVersion(undefined), "2025-06-18");
});

test("assertSafeReadPath allows bare .md, handoffs/*.md, scratchpad/*.md and rejects unsafe paths", () => {
	assert.equal(assertSafeReadPath("NOW.md"), "NOW.md");
	assert.equal(assertSafeReadPath("handoffs/2026-12-26-1200-abc.md"), "handoffs/2026-12-26-1200-abc.md");
	assert.equal(assertSafeReadPath("scratchpad/session-1.md"), "scratchpad/session-1.md");

	for (const bad of [
		"../secret.md",
		"handoffs/../secret.md",
		"other/file.md",
		"handoffs/sub/file.md",
		"handoffs\\file.md",
		"/etc/passwd.md",
		"C:/Windows/file.md",
		"handoffs/file.txt",
		"file.md\0.md",
		"",
	]) {
		assert.throws(() => assertSafeReadPath(bad), `expected throw for ${JSON.stringify(bad)}`);
	}
});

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

	// memory_read rich list & file read
	const list = handleToolCall("memory_read", {}, ctx);
	assert.equal(list.isError, undefined);
	assert.match(list.content[0].text, /deploy\.md \[project \| \d{4}-\d{2}-\d{2} \| active\] — Deploy steps/);

	const read = handleToolCall("memory_read", { file: "deploy.md" }, ctx);
	assert.equal(read.isError, undefined);
	assert.match(read.content[0].text, /verify-dist/);

	// Path traversal rejected cleanly
	const badPath = handleToolCall("memory_read", { file: "../secret.md" }, ctx);
	assert.equal(badPath.isError, true);

	// memory_search across project + global with scope tags
	const search = handleToolCall("memory_search", { query: "verify-dist" }, ctx);
	assert.equal(search.isError, undefined);
	assert.match(search.content[0].text, /\[project\] deploy\.md \[Deploy\]:/);

	const globalSearch = handleToolCall("memory_search", { query: "concise diffs" }, ctx);
	assert.equal(globalSearch.isError, undefined);
	assert.match(globalSearch.content[0].text, /\[global\] prefs\.md \[Prefs\]:/);

	// memory_maintain audit reports healthy
	const audit = handleToolCall("memory_maintain", { action: "audit" }, ctx);
	assert.equal(audit.isError, undefined);
	assert.match(audit.content[0].text, /✓ all healthy/);
});

test("memory_write: auto-frontmatter, append mode, and cache invalidation", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-write-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-write-proj-"));
	const invalidated: (string | undefined)[] = [];
	const mockCache: McpSearchCache = {
		search: () => [],
		listRich: () => [],
		invalidate: (dir) => { invalidated.push(dir); },
	};
	const ctx = { defaultCwd: project, resolver: createPathResolver(30_000), cache: mockCache };

	// Auto-frontmatter + default MEMORY.md index line
	const w1 = handleToolCall("memory_write", {
		file: "old-auth.md",
		type: "reference",
		description: "Legacy OAuth notes",
		content: "# Legacy OAuth\nUsed implicit grant.\n",
	}, ctx);
	assert.equal(w1.isError, undefined);
	assert.match(w1.content[0].text, /Updated MEMORY\.md index/);
	assert.equal(invalidated.length, 1);

	// Auto-frontmatter with valid_until and supersedes
	const w2 = handleToolCall("memory_write", {
		file: "new-auth.md",
		type: "reference",
		description: "PKCE OAuth flow",
		valid_until: "2099-12-31",
		supersedes: ["old-auth.md"],
		content: "# PKCE OAuth\nAlways use PKCE.\n",
	}, ctx);
	assert.equal(w2.isError, undefined);

	const readNew = handleToolCall("memory_read", { file: "new-auth.md" }, ctx);
	assert.match(readNew.content[0].text, /type\/reference/);
	assert.match(readNew.content[0].text, /valid_until: 2099-12-31/);
	assert.match(readNew.content[0].text, /supersedes:\n    - old-auth\.md/);

	// Append mode
	const app = handleToolCall("memory_write", {
		file: "new-auth.md",
		mode: "append",
		content: "\n## Refresh\nRotate refresh tokens.\n",
	}, ctx);
	assert.equal(app.isError, undefined);
	assert.match(app.content[0].text, /Appended to new-auth\.md/);
	assert.equal(invalidated.length, 3);

	const afterAppend = handleToolCall("memory_read", { file: "new-auth.md" }, ctx);
	assert.match(afterAppend.content[0].text, /Always use PKCE/);
	assert.match(afterAppend.content[0].text, /Rotate refresh tokens/);

	// Audit passes cleanly for auto-generated topics (except superseded note on old-auth.md)
	const memIdx = handleToolCall("memory_read", { file: "MEMORY.md" }, ctx);
	assert.match(memIdx.content[0].text, /\]\(old-auth\.md\)/);
	assert.match(memIdx.content[0].text, /\]\(new-auth\.md\)/);
});

test("memory_read: handoffs & scratchpad listing and reading", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-sub-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-sub-proj-"));
	const resolver = createPathResolver(30_000);
	const ctx = { defaultCwd: project, resolver };

	handleToolCall("memory_maintain", { action: "bootstrap" }, ctx);
	const memDir = resolver.existingMemoryHomeFor(project)!;
	mkdirSync(join(memDir, "handoffs"), { recursive: true });
	mkdirSync(join(memDir, "scratchpad"), { recursive: true });
	writeFileSync(join(memDir, "handoffs", "2026-12-26-1000-sess1.md"), "---\nunresolved: 1\ntop_signature: \"boom\"\n---\n# Handoff 1\n");
	writeFileSync(join(memDir, "scratchpad", "sess1.md"), "# Scratchpad 1\nfailure tail\n");

	assert.deepEqual(listSubdirFiles(memDir, "handoffs"), ["2026-12-26-1000-sess1.md"]);
	assert.deepEqual(listSubdirFiles(memDir, "scratchpad"), ["sess1.md"]);

	const listHandoffs = handleToolCall("memory_read", { section: "handoffs" }, ctx);
	assert.equal(listHandoffs.isError, undefined);
	assert.match(listHandoffs.content[0].text, /handoffs\/2026-12-26-1000-sess1\.md/);

	const listScratch = handleToolCall("memory_read", { section: "scratchpad" }, ctx);
	assert.equal(listScratch.isError, undefined);
	assert.match(listScratch.content[0].text, /scratchpad\/sess1\.md/);

	const readH = handleToolCall("memory_read", { file: "handoffs/2026-12-26-1000-sess1.md" }, ctx);
	assert.equal(readH.isError, undefined);
	assert.match(readH.content[0].text, /# Handoff 1/);

	const readS = handleToolCall("memory_read", { file: "scratchpad/sess1.md" }, ctx);
	assert.equal(readS.isError, undefined);
	assert.match(readS.content[0].text, /failure tail/);
	assert.ok(readMemoryFile(project, "scratchpad/sess1.md", "project", { resolver }));
});

test("memory_search: include_inactive and recall mode", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-srch-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-srch-proj-"));
	const ctx = { defaultCwd: project, resolver: createPathResolver(30_000) };

	handleToolCall("memory_write", {
		file: "expired-note.md",
		type: "project",
		description: "Expired workaround",
		valid_until: "2020-01-01",
		content: "# Expired\nUniqueExpiredToken999 workaround.\n",
	}, ctx);

	handleToolCall("memory_write", {
		file: "sqlite-fix.md",
		type: "feedback",
		description: "SQLITE_BUSY lock fix",
		content: "# SQLite busy fix\nWhen encountering sqlite_busy database is locked error, enable WAL mode.\n",
	}, ctx);

	// Default search skips expired topic
	const skipped = handleToolCall("memory_search", { query: "UniqueExpiredToken999" }, ctx);
	assert.equal(skipped.content[0].text, "(no matches)");

	// include_inactive: true finds expired topic
	const included = handleToolCall("memory_search", { query: "UniqueExpiredToken999", include_inactive: true }, ctx);
	assert.match(included.content[0].text, /\[project\] expired-note\.md \[Expired\]:/);

	// recall mode normalizes & redacts error output and finds known fix
	const recall = handleToolCall("memory_search", {
		mode: "recall",
		query: "Error: SQLITE_BUSY: database is locked token=ghp_12345678901234567890123456",
	}, ctx);
	assert.equal(recall.isError, undefined);
	assert.match(recall.content[0].text, /\[project\] sqlite-fix\.md:/);
});

test("memory_maintain: consolidate and delete actions", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-maint-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-maint-proj-"));
	const resolver = createPathResolver(30_000);
	const ctx = { defaultCwd: project, resolver };

	handleToolCall("memory_maintain", { action: "bootstrap" }, ctx);
	const memDir = resolver.existingMemoryHomeFor(project)!;

	// Seed 2 resolved sessions with the same recurring failure signature for consolidate
	const ev = {
		harness: "mcp",
		tool: "bash",
		command: "npm test",
		isError: true,
		exitCode: 1,
		outputTail: "Error: ECONNREFUSED 127.0.0.1:5432 postgres not started",
		cwd: project,
		branch: "main",
	};
	appendFailure(memDir, { ...ev, sessionId: "sess-a", ts: "2026-12-26T10:00:00Z" });
	markResolved(memDir, "sess-a", "npm test", "2026-12-26T10:05:00Z");
	appendFailure(memDir, { ...ev, sessionId: "sess-b", ts: "2026-12-26T11:00:00Z" });
	markResolved(memDir, "sess-b", "npm test", "2026-12-26T11:05:00Z");

	const cons = handleToolCall("memory_maintain", { action: "consolidate" }, ctx);
	assert.equal(cons.isError, undefined);
	assert.match(cons.content[0].text, /Consolidated 1 lesson\(s\)/);
	assert.match(cons.content[0].text, /lessons-learned\.md/);

	// Refuses deleting MEMORY.md and NOW.md
	const delMem = handleToolCall("memory_maintain", { action: "delete", file: "MEMORY.md" }, ctx);
	assert.equal(delMem.isError, true);
	assert.match(delMem.content[0].text, /protected/);

	const delNow = handleToolCall("memory_maintain", { action: "delete", file: "NOW.md" }, ctx);
	assert.equal(delNow.isError, true);

	// Deletes lessons-learned.md and strips index entry from MEMORY.md
	const delTopic = handleToolCall("memory_maintain", { action: "delete", file: "lessons-learned.md" }, ctx);
	assert.equal(delTopic.isError, undefined);
	assert.match(delTopic.content[0].text, /Deleted lessons-learned\.md/);
	assert.match(delTopic.content[0].text, /Removed index entry from MEMORY\.md/);

	const idx = handleToolCall("memory_read", { file: "MEMORY.md" }, ctx);
	assert.doesNotMatch(idx.content[0].text, /lessons-learned\.md/);

	// Direct deleteMemoryFile on nonexistent file returns deleted: false
	const missing = deleteMemoryFile(project, "nope.md", "project", { resolver });
	assert.equal(missing.deleted, false);
	assert.equal(missing.indexUpdated, false);
});

test("createMcpHandler handles initialize, annotations, resources, prompts, and errors", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-mcp-proto-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-mcp-proto-proj-"));
	const resolver = createPathResolver(30_000);
	const handleLine = createMcpHandler({ defaultCwd: project, resolver });

	// Invalid JSON -> Parse error
	const parseErr = JSON.parse(handleLine("{bad json")!);
	assert.equal(parseErr.error.code, -32700);

	// Notification (no id) -> null
	assert.equal(handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), null);

	// initialize with 2025-06-18
	const init2025 = JSON.parse(handleLine(JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
	}))!);
	assert.equal(init2025.result.protocolVersion, "2025-06-18");
	assert.equal(init2025.result.serverInfo.name, "agent-memory");
	assert.equal(init2025.result.serverInfo.version, packageVersion());
	assert.ok(init2025.result.capabilities.tools);
	assert.ok(init2025.result.capabilities.resources);
	assert.ok(init2025.result.capabilities.prompts);
	assert.match(init2025.result.instructions, /memory_context/);

	// initialize with legacy 2024-11-05 negotiates cleanly
	const init2024 = JSON.parse(handleLine(JSON.stringify({
		jsonrpc: "2.0",
		id: 2,
		method: "initialize",
		params: { protocolVersion: "2024-11-05" },
	}))!);
	assert.equal(init2024.result.protocolVersion, "2024-11-05");

	// tools/list -> 5 tools with MCP annotations
	const listRes = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }))!);
	assert.equal(listRes.result.tools.length, 5);
	const byName = Object.fromEntries(listRes.result.tools.map((tool: { name: string }) => [tool.name, tool]));
	assert.equal(byName.memory_context.annotations.readOnlyHint, true);
	assert.equal(byName.memory_read.annotations.readOnlyHint, true);
	assert.equal(byName.memory_search.annotations.readOnlyHint, true);
	assert.equal(byName.memory_write.annotations.readOnlyHint, false);
	assert.equal(byName.memory_write.annotations.destructiveHint, false);
	assert.equal(byName.memory_maintain.annotations.destructiveHint, true);

	// Seed project, handoff, and global files for resources/list + resources/read
	handleToolCall("memory_write", { file: "arch.md", content: "# Arch\nZero deps.\n" }, { defaultCwd: project, resolver });
	handleToolCall("memory_write", { file: "style.md", scope: "global", content: "# Style\nTabs.\n" }, { defaultCwd: project, resolver });
	const projDir = resolver.existingMemoryHomeFor(project)!;
	mkdirSync(join(projDir, "handoffs"), { recursive: true });
	writeFileSync(join(projDir, "handoffs", "2026-12-26-1500-abc.md"), "---\nunresolved: 2\ntop_signature: \"err\"\n---\n# Handoff\n");

	const resList = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/list" }))!);
	const uris = resList.result.resources.map((r: { uri: string }) => r.uri);
	assert.ok(uris.includes("memory://project/NOW.md"));
	assert.ok(uris.includes("memory://project/arch.md"));
	assert.ok(uris.includes("memory://project/handoffs/2026-12-26-1500-abc.md"));
	assert.ok(uris.includes("memory://global/style.md"));

	const tplList = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "resources/templates/list" }))!);
	assert.equal(tplList.result.resourceTemplates.length, 3);

	const resRead = JSON.parse(handleLine(JSON.stringify({
		jsonrpc: "2.0",
		id: 6,
		method: "resources/read",
		params: { uri: "memory://project/arch.md" },
	}))!);
	assert.equal(resRead.result.contents[0].mimeType, "text/markdown");
	assert.match(resRead.result.contents[0].text, /Zero deps/);

	const resBad = JSON.parse(handleLine(JSON.stringify({
		jsonrpc: "2.0",
		id: 7,
		method: "resources/read",
		params: { uri: "memory://project/../secret.md" },
	}))!);
	assert.equal(resBad.error.code, -32602);

	// prompts/list + prompts/get
	const pList = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "prompts/list" }))!);
	assert.deepEqual(
		pList.result.prompts.map((p: { name: string }) => p.name),
		["memory-session-start", "memory-session-end", "memory-audit"],
	);

	const pGet = JSON.parse(handleLine(JSON.stringify({
		jsonrpc: "2.0",
		id: 9,
		method: "prompts/get",
		params: { name: "memory-session-start", arguments: { cwd: "/tmp/demo" } },
	}))!);
	assert.equal(pGet.result.messages.length, 1);
	assert.match(pGet.result.messages[0].content.text, /\/tmp\/demo/);

	// Unknown method -> -32601
	const notFound = JSON.parse(handleLine(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "nope/foo" }))!);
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

test("e2e: dist/cli.js mcp handles stdio initialize -> tools/resources/prompts -> EOF", async () => {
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
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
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
					type: "project",
					description: "E2E stdio test",
					content: "# E2E\nStdio works.\n",
				},
			},
		},
		{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_context", arguments: {} } },
		{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_search", arguments: { query: "Stdio works" } } },
		{ jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "memory://project/e2e-topic.md" } },
		{ jsonrpc: "2.0", id: 7, method: "prompts/get", params: { name: "memory-audit" } },
		{ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "memory_maintain", arguments: { action: "audit" } } },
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
	assert.equal(responses.length, 8);
	assert.equal(responses[0].result.protocolVersion, "2025-06-18");
	assert.equal(responses[1].result.tools.length, 5);
	assert.match(responses[2].result.content[0].text, /Wrote e2e-topic\.md/);
	assert.match(responses[3].result.content[0].text, /e2e-topic\.md/);
	assert.match(responses[4].result.content[0].text, /\[project\] e2e-topic\.md \[E2E\]:/);
	assert.match(responses[5].result.contents[0].text, /Stdio works/);
	assert.match(responses[6].result.messages[0].content.text, /memory_maintain/);
	assert.match(responses[7].result.content[0].text, /✓ all healthy/);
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
