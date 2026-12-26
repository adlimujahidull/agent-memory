import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { memoryHomeFor } from "../src/core/paths.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Loads src/harnesses/pi.ts directly — the pi-coding-agent import is
 * type-only (erased at runtime) and typebox resolves from node_modules.
 * Importing src keeps `npm test` honest: no stale dist build artifacts.
 */
test("pi extension registers the renamed `memory` tool", () => {
	const src = readFileSync(join(root, "src", "harnesses", "pi.ts"), "utf-8");
	assert.match(src, /name:\s*"memory"/);
	assert.match(src, /registerCommand\("memory"/);
	// No legacy tool-name self-references left over.
	assert.doesNotMatch(src, /name:\s*"claude_memory"/);
	// The rename is complete inside the extension: no harness-memory strings remain.
	assert.doesNotMatch(src, /harness-memory/);
	assert.match(src, /agent-memory/);
});

/**
 * Minimal in-process harness: loads the built extension with a fake
 * ExtensionAPI plus a fire() helper that fills in default ctx fields.
 * AGENT_MEMORY_HOME points the extension at a temp memory home so tests
 * never touch the real one.
 */
async function loadExtension(memoryHome: string) {
	process.env.AGENT_MEMORY_HOME = memoryHome;
	// Handlers are stored in arrays: the extension may register multiple
	// handlers for the same event and fire() must invoke them all.
	const handlers = new Map<string, ((event: any, ctx: any) => unknown)[]>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const fake = {
		on(name: string, handler: (event: any, ctx: any) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
	};
	const mod = await import(pathToFileURL(join(root, "src", "harnesses", "pi.ts")).href);
	await mod.default(fake as any);
	return {
		tools,
		commands,
		async fire(eventName: string, event: any, overrides: Record<string, any> = {}) {
			const list = handlers.get(eventName) ?? [];
			let out: unknown;
			for (const handler of list) {
				out = await handler(event, {
					cwd: "/proj",
					hasUI: false,
					ui: { notify() {}, setStatus() {} },
					sessionManager: { getSessionId: () => "sess42" },
					...overrides,
				});
			}
			return out;
		},
	};
}

test("session_shutdown writes a handoff when failures exist", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-handoff-"));
	mkdirSync(join(dir, "projects", "-proj", "memory"), { recursive: true });
	const ext = await loadExtension(dir);
	await ext.fire("session_start", {}, { cwd: "/proj" });
	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "npm test" }, isError: true,
		content: [{ type: "text", text: "FAIL test/a.ts\nAssertionError" }],
		structuredContent: { output: "FAIL test/a.ts\nAssertionError", truncated: false, exit_code: 1, wall_time_seconds: 3 },
	}, { cwd: "/proj" });
	await ext.fire("session_shutdown", { reason: "quit" }, { cwd: "/proj", sessionManager: { getSessionId: () => "sess42" } });
	const files = readdirSync(join(dir, "projects", "-proj", "memory", "handoffs"));
	assert.equal(files.length, 1);
	assert.match(readFileSync(join(dir, "projects", "-proj", "memory", "handoffs", files[0]), "utf-8"), /# Session handoff/);
});

test("tool_result failure appends to scratchpad; success is ignored", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-loop-"));
	// session_start only connects when the project's memory home exists
	// (existingMemoryHomeFor). slug("/proj") === "-proj".
	mkdirSync(join(dir, "projects", "-proj", "memory"), { recursive: true });
	const ext = await loadExtension(dir);
	await ext.fire("session_start", {}, { cwd: "/proj" });
	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "npm test" }, isError: true,
		content: [{ type: "text", text: "FAIL test/a.ts\nAssertionError" }],
		structuredContent: { output: "FAIL test/a.ts\nAssertionError", truncated: false, exit_code: 1, wall_time_seconds: 3 },
	}, { cwd: "/proj" });
	const file = join(dir, "projects", "-proj", "memory", "scratchpad", "sess42.md");
	assert.ok(existsSync(file));
	assert.match(readFileSync(file, "utf-8"), /code\/test/);

	await ext.fire("tool_result", { toolName: "bash", input: { command: "true" }, isError: false,
		content: [{ type: "text", text: "" }], structuredContent: { output: "", truncated: false, exit_code: 0, wall_time_seconds: 0 } });
	assert.equal(readFileSync(file, "utf-8").match(/- sig:/g)!.length, 1); // unchanged
});

test("before_agent_start includes the kick-off pointer once", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-pointer-"));
	mkdirSync(join(dir, "projects", "-proj", "memory"), { recursive: true });
	// before_agent_start returns early without MEMORY.md/NOW.md — seed the index.
	writeFileSync(join(dir, "projects", "-proj", "memory", "MEMORY.md"), "# Index\n");
	const ext = await loadExtension(dir);
	await ext.fire("session_start", {}, { cwd: "/proj" });
	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "npm test" }, isError: true,
		content: [{ type: "text", text: "FAIL test/a.ts\nAssertionError" }],
		structuredContent: { output: "FAIL test/a.ts\nAssertionError", truncated: false, exit_code: 1, wall_time_seconds: 3 },
	}, { cwd: "/proj" });
	await ext.fire("session_shutdown", { reason: "quit" }, { cwd: "/proj", sessionManager: { getSessionId: () => "sess42" } });
	const res = await ext.fire("before_agent_start", { systemPrompt: "BASE" }, { cwd: "/proj" }) as any;
	assert.match(res.message.content, /unresolved failure/);
});

test("recall: failing tool_result with a known signature notifies", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-recall-"));
	const home = join(dir, "projects", "-proj", "memory");
	mkdirSync(home, { recursive: true });
	// Topic body quotes the FULL normalized signature core — what a promoted
	// lesson looks like (sig line copied into the topic).
	writeFileSync(join(home, "tools.md"), "error: emfile: too many open files at # — fix: raise ulimit -n before the bundler.\n", "utf-8");
	writeFileSync(join(home, "MEMORY.md"), "# Index\n");
	const ext = await loadExtension(dir);
	const notes: { text: string; type: string }[] = [];
	// memoryDir is bound by session_start; fire it headless so the collect
	// notify doesn't pollute `notes`.
	await ext.fire("session_start", {}, {});
	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "node build.js" }, isError: true,
		content: [{ type: "text", text: "error: EMFILE: too many open files at 1" }],
		structuredContent: { output: "error: EMFILE: too many open files at 1", truncated: false, exit_code: 1, wall_time_seconds: 1 },
	}, { hasUI: true, ui: { notify: (text: string, type: string) => notes.push({ text, type }), setStatus() {} } });
	assert.equal(notes.length, 1);
	assert.ok(notes[0].text.startsWith("Known fix"));
	assert.equal(notes[0].type, "info");
});

test("recall: unknown signature or headless (hasUI false) stays silent", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-recall2-"));
	const home = join(dir, "projects", "-proj", "memory");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "MEMORY.md"), "# Index\n");
	const ext = await loadExtension(dir);
	const notes: unknown[] = [];
	await ext.fire("session_start", {}, {});
	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "x" }, isError: true,
		content: [{ type: "text", text: "error: something novel entirely" }],
		structuredContent: { output: "error: something novel entirely", truncated: false, exit_code: 1, wall_time_seconds: 1 },
	}, { ui: { notify: () => notes.push(1), setStatus() {} } }); // default hasUI: false
	assert.equal(notes.length, 0);
});

test("memory tool supports write/read/append/list and guards path traversal & missing home", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-tool-"));
	const ext = await loadExtension(dir);
	const tool = ext.tools.get("memory");
	assert.ok(tool);

	// Before session_start connects to an existing home -> isError
	await ext.fire("session_start", {}, { cwd: "/no-such-proj" });
	const noHome = await tool.execute("c1", { action: "list" });
	assert.equal(noHome.isError, true);

	// Connect to an existing home
	const home = join(dir, "projects", "-proj", "memory");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "MEMORY.md"), "# Index\n", "utf-8");
	await ext.fire("session_start", {}, { cwd: "/proj" });

	const w = await tool.execute("c2", { action: "write", file: "topic.md", content: "hello" });
	assert.equal(w.isError, undefined);
	const a = await tool.execute("c3", { action: "append", file: "topic.md", content: " world" });
	assert.equal(a.isError, undefined);
	const r = await tool.execute("c4", { action: "read", file: "topic.md" });
	assert.equal(r.content[0].text, "hello world");
	const l = await tool.execute("c5", { action: "list" });
	assert.deepEqual(l.details.files, ["MEMORY.md", "topic.md"]);

	// Error paths: missing file, path traversal, missing read target, missing content
	assert.equal((await tool.execute("c6", { action: "read" })).isError, true);
	assert.equal((await tool.execute("c7", { action: "read", file: "../secret.md" })).isError, true);
	assert.equal((await tool.execute("c8", { action: "read", file: "missing.md" })).isError, true);
	assert.equal((await tool.execute("c9", { action: "write", file: "topic.md" })).isError, true);
});

test("session_compact writes summary file and /memory command notifies audit report", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-cmd-"));
	const home = join(dir, "projects", "-proj", "memory");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "MEMORY.md"), "# Index\n", "utf-8");
	const ext = await loadExtension(dir);
	await ext.fire("session_start", {}, { cwd: "/proj" });

	const notes: { text: string; type: string }[] = [];
	const ui = { notify: (text: string, type: string) => notes.push({ text, type }), setStatus() {} };
	await ext.fire("session_compact", { reason: "threshold", compactionEntry: { summary: "compacted summary" } }, { hasUI: true, ui });
	const summaries = readdirSync(join(home, "session-summaries"));
	assert.equal(summaries.length, 1);
	assert.match(readFileSync(join(home, "session-summaries", summaries[0]), "utf-8"), /compacted summary/);

	const cmd = ext.commands.get("memory");
	assert.ok(cmd);
	await cmd.handler("", { cwd: "/proj", ui });
	assert.ok(notes.some((n) => n.text.includes("Memory (")));
	await cmd.handler("", { cwd: "/missing-proj", ui });
	assert.ok(notes.some((n) => n.type === "warning" && n.text.includes("No memory directory")));
});

test("pi parity: passing tool_result resolves open failure before session_shutdown", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-resolve-"));
	const home = join(dir, "projects", "-proj", "memory");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "MEMORY.md"), "# Index\n");
	const ext = await loadExtension(dir);
	await ext.fire("session_start", {}, { cwd: "/proj" });

	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "npm test" }, isError: true,
		content: [{ type: "text", text: "FAIL test/a.ts\nAssertionError" }],
		structuredContent: { output: "FAIL test/a.ts\nAssertionError", exit_code: 1 },
	}, { cwd: "/proj" });

	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "npm test" }, isError: false,
		content: [{ type: "text", text: "ok" }],
		structuredContent: { output: "ok", exit_code: 0 },
	}, { cwd: "/proj" });

	await ext.fire("session_shutdown", { reason: "quit" }, { cwd: "/proj", sessionManager: { getSessionId: () => "sess42" } });
	const handoffs = readdirSync(join(home, "handoffs"));
	assert.equal(handoffs.length, 1);
	assert.match(readFileSync(join(home, "handoffs", handoffs[0]), "utf-8"), /^unresolved: 0$/m);

	const res = await ext.fire("before_agent_start", { systemPrompt: "BASE" }, { cwd: "/proj" }) as any;
	assert.ok(!res.message.content.includes("unresolved failure"));
});

test("pi parity: global memory injection, recall, search, scope=global write/list, and /memory bootstrap + distill", async (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const dir = mkdtempSync(join(tmpdir(), "am-pi-global-"));
	const globalDir = join(dir, "global", "memory");
	mkdirSync(globalDir, { recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(globalDir, "MEMORY.md"), "# Global Index\n- [prefs](prefs.md) — user prefs\n");
	writeFileSync(
		join(globalDir, "prefs.md"),
		`---\nname: prefs\ndescription: d\ntags:\n  - type/user\nmetadata:\n  node_type: memory\n  type: user\n  modified: ${today}\n---\n## EMFILE fix\nerror: emfile: too many open files at # — raise ulimit -n globally.\n`,
	);

	const ext = await loadExtension(dir);
	const notes: { text: string; type: string }[] = [];
	const ui = { notify: (text: string, type: string) => notes.push({ text, type }), setStatus() {} };

	// Global-only project: session_start still connects, before_agent_start injects global memory, recall hits global
	await ext.fire("session_start", {}, { cwd: "/proj-unseeded", hasUI: true, ui });
	const startMsg = await ext.fire("before_agent_start", { systemPrompt: "BASE" }, { cwd: "/proj-unseeded" }) as any;
	assert.match(startMsg.message.content, /Global MEMORY\.md/);
	assert.match(startMsg.systemPrompt, /global\/memory/);

	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "node build.js" }, isError: true,
		content: [{ type: "text", text: "error: EMFILE: too many open files at 1" }],
		structuredContent: { output: "error: EMFILE: too many open files at 1", exit_code: 1 },
	}, { cwd: "/proj-unseeded", hasUI: true, ui });
	assert.ok(notes.some((n) => n.text.startsWith("Known fix") && n.text.includes("prefs.md")));

	// memory tool: search + scope='global' write/read/list
	const tool = ext.tools.get("memory");
	const searchRes = await tool.execute("s1", { action: "search", query: "emfile ulimit" });
	assert.equal(searchRes.isError, undefined);
	assert.match(searchRes.content[0].text, /prefs\.md \[EMFILE fix\]:/);

	const gw = await tool.execute("g1", {
		action: "write",
		scope: "global",
		file: "style.md",
		content: `---\nname: style\ndescription: d\ntags:\n  - type/feedback\nmetadata:\n  node_type: memory\n  type: feedback\n  modified: ${today}\n---\nUse concise output.\n`,
	});
	assert.equal(gw.isError, undefined);
	const gl = await tool.execute("g2", { action: "list", scope: "global" });
	assert.ok(gl.details.files.includes("style.md"));

	// /memory bootstrap initializes project dir + /memory audit checks both + /memory distill proposes stubs
	const cmd = ext.commands.get("memory");
	await cmd.handler("bootstrap", { cwd: "/proj-new", ui });
	const projDir = memoryHomeFor("/proj-new");
	assert.equal(existsSync(join(projDir, "NOW.md")), true);
	assert.equal(existsSync(join(projDir, "MEMORY.md")), true);

	// /memory (audit) mentions both project and global
	notes.length = 0;
	await cmd.handler("", { cwd: "/proj-new", ui });
	assert.ok(notes.some((n) => n.text.includes(projDir) && n.text.includes(globalDir)));

	// Seed 2 sessions of a failure so /memory distill emits a stub
	await ext.fire("session_start", {}, { cwd: "/proj-new", hasUI: false, ui });
	for (const sid of ["s1", "s2"]) {
		await ext.fire("tool_result", {
			toolName: "bash", input: { command: "npm test" }, isError: true,
			content: [{ type: "text", text: "error: unique pi failure xyz" }],
			structuredContent: { output: "error: unique pi failure xyz", exit_code: 1 },
		}, { cwd: "/proj-new", sessionManager: { getSessionId: () => sid } });
	}
	notes.length = 0;
	await cmd.handler("distill", { cwd: "/proj-new", ui });
	assert.ok(notes.some((n) => n.text.includes("source: scratchpad/")));
});

test("pi parity: AGENT_MEMORY_DEBUG=1 writes redacted pi lifecycle traces", async (t) => {
	t.after(() => {
		delete process.env.AGENT_MEMORY_HOME;
		delete process.env.AGENT_MEMORY_DEBUG;
	});
	const dir = mkdtempSync(join(tmpdir(), "am-pi-debug-"));
	mkdirSync(join(dir, "projects", "-proj", "memory"), { recursive: true });
	writeFileSync(join(dir, "projects", "-proj", "memory", "MEMORY.md"), "# Index\n");
	process.env.AGENT_MEMORY_DEBUG = "1";

	const ext = await loadExtension(dir);
	await ext.fire("session_start", {}, { cwd: "/proj" });
	await ext.fire("before_agent_start", { systemPrompt: "BASE" }, { cwd: "/proj" });
	await ext.fire("tool_result", {
		toolName: "bash", input: { command: "curl -H 'Bearer piSecret999'" }, isError: true,
		content: [{ type: "text", text: "FAIL sk-proj-piSecretKey123" }],
		structuredContent: { output: "FAIL sk-proj-piSecretKey123", exit_code: 1 },
	}, { cwd: "/proj" });
	await ext.fire("session_shutdown", { reason: "quit" }, { cwd: "/proj" });

	const logRaw = readFileSync(join(dir, "debug.log"), "utf-8");
	assert.ok(!logRaw.includes("piSecret999"));
	assert.ok(!logRaw.includes("piSecretKey123"));
	const events = logRaw.trim().split("\n").map((l) => (JSON.parse(l) as { event: string }).event);
	assert.deepEqual(events, ["pi:session_start", "pi:before_agent_start", "pi:tool_result", "pi:session_shutdown"]);
});
