import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { install, remove, checks, detect, escapeJsString, renderPlugin } from "../src/harnesses/opencode.ts";
import { slug } from "../src/core/paths.ts";
import { nodeBin } from "../src/core/nodebin.ts";

const ORIG_USERPROFILE = process.env.USERPROFILE;
function t() {
	const root = mkdtempSync(join(tmpdir(), "hm-opencode-"));
	mkdirSync(join(root, ".config", "opencode"), { recursive: true });
	const prev = process.env.HOME;
	process.env.HOME = root;
	process.env.USERPROFILE = root;
	return { root, prev };
}
function restore(prev: string | undefined) {
	if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
	if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = ORIG_USERPROFILE;
}

test("detect requires ~/.config/opencode", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-opencode-"));
	const prev = process.env.HOME;
	process.env.HOME = root;
	process.env.USERPROFILE = root;
	assert.equal(detect(), false);
	mkdirSync(join(root, ".config", "opencode"), { recursive: true });
	assert.equal(detect(), true);
	restore(prev);
});

test("install copies the plugin; it targets .agent-memory, not .claude/projects", () => {
	const { root, prev } = t();
	install({ root: join(root, ".agent-memory") });
	const p = join(root, ".config", "opencode", "plugins", "agent-memory.ts");
	assert.ok(existsSync(p));
	const text = readFileSync(p, "utf-8");
	assert.ok(text.includes(".agent-memory")); // env fallback: join(homedir(), ".agent-memory")
	assert.ok(text.includes("AGENT_MEMORY_HOME")); // the home root honors the override
	assert.ok(text.includes('"audit"')); // the CLI is invoked WITH the audit subcommand
	assert.ok(!text.includes(".claude/projects"));
	// The node path is BAKED at install time: plugins run inside opencode's Bun
	// process, so runtime nodeBin() there is the opencode binary itself.
	assert.ok(text.includes(`execFileSync("${escapeJsString(nodeBin())}"`), "node path not baked into the plugin");
	assert.ok(!text.includes("__NODE_BIN__"), "template placeholder leaked into the installed plugin");
	// The memory root is baked too; AGENT_MEMORY_HOME stays only an override.
	assert.ok(text.includes(`process.env.AGENT_MEMORY_HOME || "${escapeJsString(join(root, ".agent-memory"))}"`), "memory root not baked");
	assert.ok(!text.includes("__AGENT_MEMORY_ROOT__"));
	assert.match(text, /^\/\/ agent-memory-template: [0-9a-f]{16} /);
	restore(prev);
});

test("install without adoptLegacy keeps the legacy claude-memory plugin", () => {
	const { root, prev } = t();
	const legacy = join(root, ".config", "opencode", "plugins", "claude-memory.ts");
	mkdirSync(join(root, ".config", "opencode", "plugins"), { recursive: true });
	writeFileSync(legacy, "// legacy plugin\n");
	install({ root: join(root, ".agent-memory") });
	assert.equal(readFileSync(legacy, "utf-8"), "// legacy plugin\n");
	assert.ok(existsSync(join(root, ".config", "opencode", "plugins", "agent-memory.ts")));
	restore(prev);
});

test("adoptLegacy moves the legacy plugin aside; remove restores it byte-for-byte", () => {
	const { root, prev } = t();
	const plugins = join(root, ".config", "opencode", "plugins");
	const legacy = join(plugins, "claude-memory.ts");
	mkdirSync(plugins, { recursive: true });
	const bytes = Buffer.from([0x2f, 0x2f, 0x20, 0xff, 0x00, 0x0a]); // deliberately not UTF-8
	writeFileSync(legacy, bytes);
	const memRoot = join(root, ".agent-memory");
	install({ root: memRoot, adoptLegacy: true });
	assert.equal(existsSync(legacy), false);
	assert.equal(readdirSync(plugins).filter((f) => f.startsWith("claude-memory.ts.bak-")).length, 1);
	remove({ root: memRoot });
	assert.deepEqual(readFileSync(legacy), bytes);
	assert.deepEqual(readdirSync(plugins).filter((f) => f.startsWith("claude-memory.ts.bak-")), []);
	restore(prev);
});

test("install without --adopt-legacy leaves the legacy plugin in place and says so", () => {
	const { root, prev } = t();
	const legacy = join(root, ".config", "opencode", "plugins", "claude-memory.ts");
	mkdirSync(join(root, ".config", "opencode", "plugins"), { recursive: true });
	writeFileSync(legacy, "// legacy plugin\n");
	const report = install({ root: join(root, ".agent-memory") });
	assert.ok(existsSync(legacy));
	assert.ok(report.lines.some((l) => l.includes("legacy plugin") && l.includes("--adopt-legacy")));
	restore(prev);
});

test("install adopts over the pre-rename harness-memory.ts plugin (moved aside with adoptLegacy, warned without)", () => {
	const { root, prev } = t();
	const legacy = join(root, ".config", "opencode", "plugins", "harness-memory.ts");
	mkdirSync(join(root, ".config", "opencode", "plugins"), { recursive: true });
	writeFileSync(legacy, "// pre-rename plugin (0.1.x)\n");
	// without --yes: kept, warned (never delete user files unasked)
	const warn = install({ root: join(root, ".agent-memory") });
	assert.ok(existsSync(legacy));
	assert.ok(warn.lines.some((l) => l.includes("harness-memory.ts") && l.includes("--adopt-legacy")), `no legacy warning: ${warn.lines}`);
	// with adoptLegacy: moved aside so it does not double-report alongside ours
	install({ root: join(root, ".agent-memory"), adoptLegacy: true });
	assert.equal(existsSync(legacy), false);
	assert.ok(existsSync(join(root, ".config", "opencode", "plugins", "agent-memory.ts")));
	restore(prev);
});

test("remove deletes a pre-rename plugin file recorded in the manifest (old-install revert)", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	// An 0.1.x install recorded .../harness-memory.ts in its manifest.
	const oldPlugin = join(root, ".config", "opencode", "plugins", "harness-memory.ts");
	mkdirSync(join(root, ".config", "opencode", "plugins"), { recursive: true });
	writeFileSync(oldPlugin, "// pre-rename plugin (0.1.x)\n");
	mkdirSync(memRoot, { recursive: true });
	writeFileSync(
		join(memRoot, "install-manifest.json"),
		JSON.stringify({ version: 1, installedAt: "2026-01-01T00:00:00Z", migrations: [], harnesses: { opencode: { files: [{ path: oldPlugin }], edits: [] } } }),
		"utf-8",
	);
	remove({ root: memRoot });
	assert.equal(existsSync(oldPlugin), false, "old-install plugin not removed");
	restore(prev);
});

test("remove deletes the plugin file", () => {
	const { root, prev } = t();
	install({ root: join(root, ".agent-memory") });
	const p = join(root, ".config", "opencode", "plugins", "agent-memory.ts");
	assert.ok(existsSync(p));
	remove({ root: join(root, ".agent-memory") });
	assert.equal(existsSync(p), false);
	restore(prev);
});

test("second install leaves exactly one plugin file", () => {
	const { root, prev } = t();
	install({ root: join(root, ".agent-memory") });
	install({ root: join(root, ".agent-memory") });
	const files = readdirSync(join(root, ".config", "opencode", "plugins")).filter((f) => f.endsWith(".ts"));
	assert.deepEqual(files.sort(), ["agent-memory.ts"]);
	restore(prev);
});

test("checks report opencode-plugin presence", () => {
	const { root, prev } = t();
	const r = join(root, ".agent-memory");
	const before = checks({ root: r }).find((c) => c.name === "opencode-plugin")!;
	assert.equal(before.ok, false);
	install({ root: r });
	const after = checks({ root: r }).find((c) => c.name === "opencode-plugin")!;
	assert.equal(after.ok, true);
	restore(prev);
});

// --- loop hooks: tool.execute.after capture + session.idle living handoff ---

const CLI_ENTRY = join(import.meta.dirname, "..", "src", "cli.ts");

function memoryDir(home: string, dir: string): string {
	// CLI resolves project memory as $AGENT_MEMORY_HOME/projects/<slug(dir)>/memory,
	// where dir is the directory passed to the plugin factory.
	return join(home, "projects", slug(dir), "memory");
}

// Load the INSTALLED (baked) plugin with a stubbed @opencode-ai/plugin: the
// stub only satisfies the factory call — the hooks under test never touch
// opencode runtime types. The plugin spawns MEMORY_HOME/bin/cli.js, so a shim
// to the TS entry stands in for the installed CLI.
async function loadPlugin(home: string) {
	const prevHome = process.env.HOME;
	const prevMem = process.env.AGENT_MEMORY_HOME;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.AGENT_MEMORY_HOME = home;
	try {
		install({ root: join(home, ".agent-memory") });
		const stub = join(home, "node_modules", "@opencode-ai", "plugin");
		mkdirSync(stub, { recursive: true });
		writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "@opencode-ai/plugin", version: "0.0.0", type: "module", main: "index.js" }));
		writeFileSync(
			join(stub, "index.js"),
			"const schema = { string: () => ({ optional() {} }), enum: () => ({ optional() {} }) };\nexport const tool = Object.assign(() => ({}), { schema });\n",
		);
		mkdirSync(join(home, "bin"), { recursive: true });
		writeFileSync(
			join(home, "bin", "cli.js"),
			`import(${JSON.stringify(pathToFileURL(CLI_ENTRY).href)}).catch((e) => { console.error(e); process.exitCode = 1; });\n`,
		);
		// CLI capture/handoff no-op unless the project memory dir already exists.
		// Project dir deliberately differs from process.cwd(): the plugin must
		// resolve memory against the factory's directory, never the host cwd.
		const dir = join(home, "project");
		mkdirSync(memoryDir(home, dir), { recursive: true });
		const mod = await import(pathToFileURL(join(home, ".config", "opencode", "plugins", "agent-memory.ts")).href);
		const hooks = await mod.default({ directory: dir });
		return { hooks, dir };
	} finally {
		restore(prevHome);
		if (prevMem === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prevMem;
	}
}

test("tool.execute.after captures failures; success is skipped; session.idle writes a dirty-flag handoff", async () => {
	const home = mkdtempSync(join(tmpdir(), "am-oc-loop-"));
	const { hooks, dir } = await loadPlugin(home);
	const file = join(memoryDir(home, dir), "scratchpad", "oc1.md");

	// Success-shaped output must not trip the failure heuristic.
	await hooks["tool.execute.after"](
		{ tool: "bash", sessionID: "oc1", callID: "c1", args: { command: "ls" } },
		{ title: "ls", output: "file.ts\nfile.js", metadata: {} },
	);
	assert.equal(existsSync(file), false);

	await hooks["tool.execute.after"](
		{ tool: "bash", sessionID: "oc1", callID: "c2", args: { command: "npm test" } },
		{ title: "npm test", output: "FAIL a\nAssertionError\nExit code: 1", metadata: {} },
	);
	assert.ok(existsSync(file));

	await hooks.event({ event: { type: "session.idle", properties: { sessionID: "oc1" } } });
	assert.equal(readdirSync(join(memoryDir(home, dir), "handoffs")).length, 1);
	// Dirty flag consumed: a second idle with no new failures writes nothing.
	await hooks.event({ event: { type: "session.idle", properties: { sessionID: "oc1" } } });
	assert.equal(readdirSync(join(memoryDir(home, dir), "handoffs")).length, 1);
});

test("adapter install and remove refuse a corrupt manifest instead of overwriting it", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	mkdirSync(memRoot, { recursive: true });
	writeFileSync(join(memRoot, "install-manifest.json"), "{ not valid json");
	assert.throws(() => install({ root: memRoot }), /corrupt/);
	assert.throws(() => remove({ root: memRoot }), /corrupt/);
	assert.equal(readFileSync(join(memRoot, "install-manifest.json"), "utf-8"), "{ not valid json");
	assert.equal(existsSync(join(root, ".config", "opencode", "plugins", "agent-memory.ts")), false, "install wrote the plugin");
	restore(prev);
});

test("checks: hand-edited plugin is stale; re-init backs it up and doctor is ok again", () => {
	const { root, prev } = t();
	const r = join(root, ".agent-memory");
	const plugins = join(root, ".config", "opencode", "plugins");
	const p = join(plugins, "agent-memory.ts");
	install({ root: r });
	writeFileSync(p, readFileSync(p, "utf-8") + "// my tweak\n");
	const stale = checks({ root: r }).find((c) => c.name === "opencode-plugin")!;
	assert.equal(stale.ok, false);
	assert.match(stale.detail!, /stale, re-run init/);
	const report = install({ root: r });
	assert.ok(report.lines.some((l) => l.startsWith("backed up hand-edited")), `${report.lines}`);
	const baks = readdirSync(plugins).filter((f) => f.startsWith("agent-memory.ts.bak-"));
	assert.equal(baks.length, 1);
	assert.ok(readFileSync(join(plugins, baks[0]), "utf-8").endsWith("// my tweak\n"));
	assert.equal(checks({ root: r }).find((c) => c.name === "opencode-plugin")!.ok, true);
	// unchanged re-init takes no extra backup
	install({ root: r });
	assert.equal(readdirSync(plugins).filter((f) => f.startsWith("agent-memory.ts.bak-")).length, 1);
	restore(prev);
});

test("session.compacted (documented v1 shape) writes a session summary; a v2 summary wins", async () => {
	const home = mkdtempSync(join(tmpdir(), "am-oc-compact-"));
	const { hooks, dir } = await loadPlugin(home);
	const summaries = () => { try { return readdirSync(join(memoryDir(home, dir), "session-summaries")); } catch { return []; } };
	// EventSessionCompacted in @opencode-ai/sdk: { type: "session.compacted", properties: { sessionID } }
	await hooks.event({ event: { type: "session.compacted", properties: { sessionID: "ses_v1aaaaaa" } } });
	assert.equal(summaries().length, 1);
	assert.match(readFileSync(join(memoryDir(home, dir), "session-summaries", summaries()[0]), "utf-8"), /session: ses_v1aaaaaa/);
	await hooks.event({ event: { type: "session.next.compaction.ended", properties: { timestamp: 1, sessionID: "ses_v2bbbbbb", messageID: "m", reason: "auto", text: "real summary", recent: "" } } });
	await hooks.event({ event: { type: "session.compacted", properties: { sessionID: "ses_v2bbbbbb" } } });
	const v2 = summaries().filter((f) => f.includes("ses_v2bb"));
	assert.equal(v2.length, 1);
	assert.match(readFileSync(join(memoryDir(home, dir), "session-summaries", v2[0]), "utf-8"), /real summary/);
});

test("hand-edit backups rotate (last 3, in the manifest); remove still restores the pre-install file", () => {
	const { root, prev } = t();
	const r = join(root, ".agent-memory");
	const plugins = join(root, ".config", "opencode", "plugins");
	const p = join(plugins, "agent-memory.ts");
	mkdirSync(plugins, { recursive: true });
	writeFileSync(p, "// user's own original\n");
	install({ root: r });
	for (let i = 0; i < 5; i++) {
		writeFileSync(p, readFileSync(p, "utf-8") + `// tweak ${i}\n`);
		install({ root: r });
		const t0 = Date.now(); while (Date.now() === t0) { /* distinct .bak-<ms> names */ }
	}
	const rec = JSON.parse(readFileSync(join(r, "install-manifest.json"), "utf-8")).harnesses.opencode.files.find((f: { path: string }) => f.path === p);
	assert.equal(rec.editBackups.length, 3);
	assert.ok(readFileSync(rec.editBackups[2], "utf-8").includes("// tweak 4"));
	const baks = readdirSync(plugins).filter((f) => f.startsWith("agent-memory.ts.bak-")).map((f) => join(plugins, f));
	assert.deepEqual(baks.sort(), [rec.backupPath, ...rec.editBackups].sort());
	remove({ root: r });
	assert.equal(readFileSync(p, "utf-8"), "// user's own original\n");
	// hand-edit backups go with the uninstall (the pre-install backup is the only .bak- left)
	assert.deepEqual(readdirSync(plugins).filter((f) => f.startsWith("agent-memory.ts.bak-")).map((f) => join(plugins, f)), [rec.backupPath]);
	remove({ root: r }); // second remove: no record left, no throw
	restore(prev);
});

test("plugin policy is the shared instruction text; doctor audit never blocks a prompt", async () => {
	const home = mkdtempSync(join(tmpdir(), "am-oc-policy-"));
	const { hooks, dir } = await loadPlugin(home);
	writeFileSync(join(memoryDir(home, dir), "MEMORY.md"), "# Memory\n"); // transform skips the digest without one
	const run = async () => {
		const out = { system: [] as string[] };
		await hooks["experimental.chat.system.transform"]({}, out);
		return out.system.join("\n");
	};
	const first = await run();
	assert.ok(first.includes("# Shared memory (pi / Claude Code / Codex / opencode / Antigravity)"), first.slice(0, 200));
	assert.ok(!first.includes("__MEMORY_POLICY__"));
	let text = first;
	for (let i = 0; i < 100 && !text.includes("Memory health"); i++) {
		await new Promise((res) => setTimeout(res, 100));
		text = await run();
	}
	assert.ok(text.includes("Memory health"), "async audit result never landed");
});

test("opencode-plugin check ignores the node binary path", () => {
	const { root, prev } = t();
	const r = join(root, ".agent-memory");
	const p = join(root, ".config", "opencode", "plugins", "agent-memory.ts");
	install({ root: r });
	const text = readFileSync(p, "utf-8");
	const body = text.replace(/^\/\/ agent-memory-template:.*\n/m, "").replaceAll(escapeJsString(nodeBin()), "/other/node");
	const h = createHash("sha256").update(body).digest("hex").slice(0, 16);
	writeFileSync(p, `// agent-memory-template: ${h} src=${text.match(/ src=([0-9a-f]{16}) /)![1]} (x)\n${body}`);
	assert.equal(checks({ root: r }).find((c) => c.name === "opencode-plugin")!.ok, true);
	restore(prev);
});

test("escapeJsString and renderPlugin escape Windows backslashes into valid JS string literals", () => {
	assert.equal(escapeJsString("C:\\Users\\alice\\.agent-memory"), "C:\\\\Users\\\\alice\\\\.agent-memory");
	const rendered = renderPlugin("C:\\Users\\alice\\.agent-memory");
	assert.ok(rendered.includes('process.env.AGENT_MEMORY_HOME || "C:\\\\Users\\\\alice\\\\.agent-memory"'));
});
