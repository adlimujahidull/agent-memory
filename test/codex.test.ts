import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { install, remove, checks, detect } from "../src/harnesses/codex.ts";
import { nodeBin } from "../src/core/nodebin.ts";

const HOOK_NAME = process.platform === "win32" ? "session-start-codex.cmd" : "session-start-codex.sh";
const ORIG_USERPROFILE = process.env.USERPROFILE;
function t() {
	const root = mkdtempSync(join(tmpdir(), "hm-codex-"));
	mkdirSync(join(root, ".codex"), { recursive: true });
	const prev = process.env.HOME;
	process.env.HOME = root;
	process.env.USERPROFILE = root;
	return { root, prev };
}
function restore(prev: string | undefined) {
	if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
	if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = ORIG_USERPROFILE;
}

test("detect requires ~/.codex", () => {
	const { root, prev } = t();
	assert.equal(detect(), true); // t() creates ~/.codex (Step 3 note: create the dir before asserting true)
	restore(prev);
});

test("detect is false without ~/.codex", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-codex-"));
	const prev = process.env.HOME;
	process.env.HOME = root;
	process.env.USERPROFILE = root;
	assert.equal(detect(), false);
	mkdirSync(join(root, ".codex"), { recursive: true });
	assert.equal(detect(), true);
	restore(prev);
});

test("install writes config block, hook script, AGENTS.md section, prompt; idempotent", () => {
	const { root, prev } = t();
	const cfg = join(root, ".codex", "config.toml");
	writeFileSync(cfg, 'model = "x"\n');
	install({ root: join(root, ".agent-memory") });
	const hj = join(root, ".codex", "hooks.json");
	assert.equal(readFileSync(cfg, "utf-8"), 'model = "x"\n'); // config.toml untouched
	assert.ok(readFileSync(hj, "utf-8").includes(HOOK_NAME));
	assert.ok(existsSync(join(root, ".agent-memory", "bin", HOOK_NAME)));
	assert.ok(readFileSync(join(root, ".codex", "AGENTS.md"), "utf-8").includes("BEGIN agent-memory"));
	assert.ok(existsSync(join(root, ".codex", "prompts", "memory.md")));
	install({ root: join(root, ".agent-memory") });
	assert.equal(JSON.parse(readFileSync(hj, "utf-8")).hooks.SessionStart.length, 1);
	restore(prev);
});

test("install adopts over the old hand-wired claude-memory block", () => {
	const { root, prev } = t();
	const cfg = join(root, ".codex", "config.toml");
	writeFileSync(cfg, '# BEGIN claude-memory hook\n[[hooks.SessionStart]]\nhooks = [{ type = "command", command = "sh /tmp/codex-mem-hook.sh" }]\n# END claude-memory hook\n');
	install({ root: join(root, ".agent-memory") });
	const c = readFileSync(cfg, "utf-8");
	assert.ok(!c.includes("codex-mem-hook.sh"));
	assert.ok(readFileSync(join(root, ".codex", "hooks.json"), "utf-8").includes(HOOK_NAME));
	restore(prev);
});

test("remove unwires config + AGENTS.md + prompt", () => {
	const { root, prev } = t();
	install({ root: join(root, ".agent-memory") });
	remove({ root: join(root, ".agent-memory") });
	assert.equal(existsSync(join(root, ".codex", "hooks.json")), false);
	assert.ok(!readFileSync(join(root, ".codex", "AGENTS.md"), "utf-8").includes("BEGIN agent-memory"));
	assert.equal(existsSync(join(root, ".codex", "prompts", "memory.md")), false);
	restore(prev);
});

test("install adopts over a pre-existing user prompt (backup + self-heal)", () => {
	const { root, prev } = t();
	const prPath = join(root, ".codex", "prompts", "memory.md");
	mkdirSync(join(root, ".codex", "prompts"), { recursive: true });
	writeFileSync(prPath, "my custom user audit prompt");
	install({ root: join(root, ".agent-memory") });
	const after = readFileSync(prPath, "utf-8");
	assert.ok(after.includes("memory-doctor audit")); // replaced by promptText
	assert.ok(!after.includes("my custom user audit prompt"));
	const baks = readdirSync(join(root, ".codex", "prompts")).filter((f) => f.startsWith("memory.md.bak-"));
	assert.equal(baks.length, 1);
	assert.equal(readFileSync(join(root, ".codex", "prompts", baks[0]), "utf-8"), "my custom user audit prompt");
	restore(prev);
});

test("remove restores a pre-existing user prompt from its backup", () => {
	const { root, prev } = t();
	const prPath = join(root, ".codex", "prompts", "memory.md");
	mkdirSync(join(root, ".codex", "prompts"), { recursive: true });
	writeFileSync(prPath, "my custom user audit prompt");
	install({ root: join(root, ".agent-memory") });
	remove({ root: join(root, ".agent-memory") });
	assert.equal(readFileSync(prPath, "utf-8"), "my custom user audit prompt");
	restore(prev);
});

test("remove leaves legacy config content byte-identical (no adoption on remove)", () => {
	const { root, prev } = t();
	const cfg = join(root, ".codex", "config.toml");
	const legacy = '# BEGIN claude-memory hook\n[[hooks.SessionStart]]\nhooks = [{ type = "command", command = "sh /tmp/codex-mem-hook.sh" }]\n# END claude-memory hook\n';
	writeFileSync(cfg, legacy);
	remove({ root: join(root, ".agent-memory") });
	assert.equal(readFileSync(cfg, "utf-8"), legacy);
	restore(prev);
});

test("checks flag trust state from hooks.state", () => {
	const { root, prev } = t();
	install({ root: join(root, ".agent-memory") });
	const cfg = join(root, ".codex", "config.toml");
	const c1 = checks({ root: join(root, ".agent-memory") });
	assert.equal(c1.find((c) => c.name === "codex-trust")!.detail, "trust pending");
	writeFileSync(cfg, '[hooks.state]\n[hooks.state."/Users/x/.codex/config.toml:session_start:0:0"]\ntrusted_hash = "sha256:abc"\n');
	assert.equal(checks({ root: join(root, ".agent-memory") }).find((c) => c.name === "codex-trust")!.detail, "trust pending"); // old config.toml key: needs re-approval
	writeFileSync(cfg, `[hooks.state]\n[hooks.state."${join(root, ".codex", "hooks.json")}:session_start:1:0"]\ntrusted_hash = "sha256:abc"\n`);
	assert.equal(checks({ root: join(root, ".agent-memory") }).find((c) => c.name === "codex-trust")!.detail, "trust pending"); // wrong index
	writeFileSync(cfg, `[hooks.state]\n[hooks.state."${join(root, ".codex", "hooks.json")}:session_start:0:0"]\ntrusted_hash = "sha256:abc"\n`);
	const c2 = checks({ root: join(root, ".agent-memory") });
	assert.equal(c2.find((c) => c.name === "codex-trust")!.detail, "trusted");
	restore(prev);
});

test("rendered hook wrapper bakes the node binary (nodeBin()), not a bare 'node'", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	install({ root: memRoot });
	const wrapper = readFileSync(join(memRoot, "bin", HOOK_NAME), "utf-8");
	assert.ok(!wrapper.includes("__AGENT_MEMORY_ROOT__"), "root placeholder not rendered");
	assert.ok(!wrapper.includes("__NODE_BIN__"), "node-bin placeholder not rendered");
	if (process.platform === "win32") {
		assert.ok(wrapper.startsWith("@echo off\r\n"), `expected @echo off header:\n${wrapper}`);
		assert.ok(wrapper.includes(`"${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" --home="${memRoot}" session-start-codex`));
	} else {
		assert.ok(wrapper.includes(`exec "${nodeBin()}"`), `wrapper does not bake the node binary:\n${wrapper}`);
		assert.ok(!wrapper.includes("exec node "), `wrapper still uses a bare node:\n${wrapper}`);
	}
	restore(prev);
});

test("re-init migrates legacy harness-memory config + AGENTS.md blocks to the agent-memory tag", () => {
	const { root, prev } = t();
	const cfg = join(root, ".codex", "config.toml");
	const md = join(root, ".codex", "AGENTS.md");
	writeFileSync(cfg, 'model = "x"\n\n# BEGIN harness-memory\n[[hooks.SessionStart]]\nhooks = [{ type = "command", command = "/old/bin/session-start-codex.sh" }]\n# END harness-memory\n');
	writeFileSync(md, "user notes\n\n# BEGIN harness-memory\nold instruction text\n# END harness-memory\n");
	install({ root: join(root, ".agent-memory") });
	const cfgAfter = readFileSync(cfg, "utf-8");
	assert.equal(cfgAfter, 'model = "x"\n');
	assert.ok(JSON.parse(readFileSync(join(root, ".codex", "hooks.json"), "utf-8")).hooks.SessionStart[0].hooks[0].command.includes(join(root, ".agent-memory", "bin")));
	const mdAfter = readFileSync(md, "utf-8");
	assert.ok(mdAfter.includes("# BEGIN agent-memory"));
	assert.ok(!mdAfter.includes("BEGIN harness-memory"));
	assert.ok(!mdAfter.includes("old instruction text"));
	assert.ok(mdAfter.includes("user notes"));
	restore(prev);
});

test("remove excises legacy harness-memory blocks (old-install revert)", () => {
	const { root, prev } = t();
	const cfg = join(root, ".codex", "config.toml");
	const md = join(root, ".codex", "AGENTS.md");
	writeFileSync(cfg, 'model = "x"\n\n# BEGIN harness-memory\n[[hooks.SessionStart]]\nhooks = [{ type = "command", command = "/old/bin/session-start-codex.sh" }]\n# END harness-memory\n');
	writeFileSync(md, "user notes\n\n# BEGIN harness-memory\nold instruction text\n# END harness-memory\n");
	remove({ root: join(root, ".agent-memory") });
	assert.ok(!readFileSync(cfg, "utf-8").includes("SessionStart"));
	const mdAfter = readFileSync(md, "utf-8");
	assert.ok(!mdAfter.includes("BEGIN harness-memory"));
	assert.ok(mdAfter.includes("user notes"));
	restore(prev);
});

test("install refuses on a dangling BEGIN marker in AGENTS.md (no data loss)", () => {
	const { root, prev } = t();
	const md = join(root, ".codex", "AGENTS.md");
	const dangling = "user notes\n\n# BEGIN agent-memory\nprecious user content\n";
	writeFileSync(md, dangling);
	assert.throws(() => install({ root: join(root, ".agent-memory") }), /without its matching/);
	assert.equal(readFileSync(md, "utf-8"), dangling); // untouched
	restore(prev);
});

test("B1 regression: re-init and remove keep Codex's own tables written inside our old config.toml block", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	const cfg = join(root, ".codex", "config.toml");
	const hj = join(root, ".codex", "hooks.json");
	// Real layout: Codex appended [hooks.state] + [tui] before our END marker (no trailing newline).
	const foreign = '[hooks.state]\n\n[hooks.state."/Users/x/.codex/config.toml:session_start:0:0"]\ntrusted_hash = "sha256:90b1"\nenabled = true\n\n[tui]\nscreen_reader_detection_done = true';
	writeFileSync(cfg, `model = "x"\n\n[model_providers.p]\nname = "P"\n\n# BEGIN agent-memory\n[[hooks.SessionStart]]\nhooks = [{ type = "command", command = "${memRoot}/bin/session-start-codex.sh" }]\n\n${foreign}\n# END agent-memory`);
	const r = install({ root: memRoot });
	assert.ok(r.lines.some((l) => l.includes("re-approve it via /hooks")), r.lines.join("\n"));
	const after = readFileSync(cfg, "utf-8");
	assert.equal(after, `model = "x"\n\n[model_providers.p]\nname = "P"\n\n${foreign}\n`); // newline kept at EOF
	assert.ok(JSON.parse(readFileSync(hj, "utf-8")).hooks.SessionStart[0].hooks[0].command.endsWith(HOOK_NAME));
	install({ root: memRoot }); // re-run: no change
	assert.equal(readFileSync(cfg, "utf-8"), after);
	remove({ root: memRoot });
	assert.equal(readFileSync(cfg, "utf-8"), after);
	assert.equal(existsSync(hj), false);
	restore(prev);
});

test("hooks.json: keeps the user's own hooks and our group's position; remove drops only ours", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	const hj = join(root, ".codex", "hooks.json");
	const mine = { matcher: "startup", hooks: [{ type: "command", command: "mine.sh" }] };
	writeFileSync(hj, JSON.stringify({ description: "d", hooks: { SessionStart: [mine], Stop: [mine] } }));
	install({ root: memRoot });
	install({ root: memRoot });
	const j = JSON.parse(readFileSync(hj, "utf-8"));
	assert.equal(j.hooks.SessionStart.length, 2);
	assert.deepEqual(j.hooks.SessionStart[0], mine);
	remove({ root: memRoot });
	assert.deepEqual(JSON.parse(readFileSync(hj, "utf-8")), { description: "d", hooks: { SessionStart: [mine], Stop: [mine] } });
	writeFileSync(hj, "{ nope");
	assert.throws(() => install({ root: memRoot }), /not valid JSON/);
	restore(prev);
});

test("hooks.json: our hook sharing a group with the user's — re-init updates only ours, remove keeps the group", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	const hj = join(root, ".codex", "hooks.json");
	const theirs = { type: "command", command: "mine.sh" };
	writeFileSync(hj, JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [theirs, { type: "command", command: "/old/bin/session-start-codex.sh" }] }] } }));
	install({ root: memRoot });
	assert.deepEqual(JSON.parse(readFileSync(hj, "utf-8")).hooks.SessionStart, [
		{ matcher: "startup", hooks: [theirs, { type: "command", command: join(memRoot, "bin", HOOK_NAME) }] },
	]);
	remove({ root: memRoot });
	assert.deepEqual(JSON.parse(readFileSync(hj, "utf-8")).hooks.SessionStart, [{ matcher: "startup", hooks: [theirs] }]);
	restore(prev);
});

test("hooks.json with an unexpected shape: install refuses, file untouched", () => {
	const { root, prev } = t();
	const hj = join(root, ".codex", "hooks.json");
	for (const bad of ["[]", '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}', "null"]) {
		writeFileSync(hj, bad);
		assert.throws(() => install({ root: join(root, ".agent-memory") }), /refusing to modify/, bad);
		assert.equal(readFileSync(hj, "utf-8"), bad);
	}
	restore(prev);
});

test("codex-hook check does not depend on the node binary path", { skip: process.platform === "win32" }, () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	install({ root: memRoot });
	const p = join(memRoot, "bin", "session-start-codex.sh");
	const text = readFileSync(p, "utf-8");
	// Same template + root rendered by another node: restamp with the swapped binary.
	const body = text.replace(/^# agent-memory-template:.*\n/m, "").replaceAll(nodeBin(), "/other/node");
	const src = text.match(/ src=([0-9a-f]{16}) /)![1];
	const h = createHash("sha256").update(body).digest("hex").slice(0, 16);
	writeFileSync(p, body.replace("\n", `\n# agent-memory-template: ${h} src=${src} (x)\n`));
	assert.equal(checks({ root: memRoot }).find((c) => c.name === "codex-hook")!.ok, true);
	restore(prev);
});

test("codex-hook check: stamped wrapper after the shebang; a hand edit reads stale, re-run init", { skip: process.platform === "win32" }, () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	install({ root: memRoot });
	const p = join(memRoot, "bin", "session-start-codex.sh");
	const wrapper = readFileSync(p, "utf-8");
	assert.match(wrapper, /^#!\/bin\/sh\n# agent-memory-template: [0-9a-f]{16} /);
	assert.equal(checks({ root: memRoot }).find((c) => c.name === "codex-hook")!.ok, true);
	writeFileSync(p, wrapper.replace("session-start-codex\n", "session-start-codex --x\n"));
	const c = checks({ root: memRoot }).find((c) => c.name === "codex-hook")!;
	assert.equal(c.ok, false);
	assert.match(c.detail!, /stale, re-run init/);
	restore(prev);
});

test("codex-features check flags only an explicit hooks = false under [features]", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	const cfg = join(root, ".codex", "config.toml");
	install({ root: memRoot });
	const feat = () => checks({ root: memRoot }).find((c) => c.name === "codex-features")!;
	writeFileSync(cfg, 'model = "x"\n');
	assert.equal(feat().ok, true);
	writeFileSync(cfg, '[features]\njs_repl = false\nhooks = false\n\n[tui]\nx = 1\n');
	assert.equal(feat().ok, false);
	assert.match(feat().detail!, /remove `hooks = false` from \[features\]/);
	writeFileSync(cfg, '[features]\nhooks = true\n');
	assert.equal(feat().ok, true);
	writeFileSync(cfg, '[features]\njs_repl = false\n\n[other]\nhooks = false\n'); // other table: not ours to judge
	assert.equal(feat().ok, true);
	writeFileSync(cfg, 'model = "x"\nfeatures.hooks = false\n\n[tui]\nx = 1\n'); // top-level dotted key
	assert.equal(feat().ok, false);
	writeFileSync(cfg, '[tui]\nfeatures.hooks = false\n'); // dotted key inside another table: tui.features.hooks
	assert.equal(feat().ok, true);
	restore(prev);
});

test("stray memory paths outside our AGENTS.md block: warn-only check + init hint, file untouched", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	const md = join(root, ".codex", "AGENTS.md");
	const user = "# notes\n- home = `~/.claude/projects/<slug>/memory/`\n\n```\n/Users/x/.claude/projects/-Users-x/memory/\n```\nok: ~/.agent-memory/projects/a/memory and the /memory prompt and bin/memory-doctor and node ~/.pi/agent/extensions/memory/cli.ts\n";
	writeFileSync(md, user);
	const r = install({ root: memRoot });
	const after = readFileSync(md, "utf-8");
	assert.ok(after.startsWith(user), "user content changed");
	assert.ok(after.includes(`${memRoot}/projects/<slug>/memory`), "our block should mention the root (and is not flagged)");
	const warns = r.lines.filter((l) => l.startsWith("warn: memory path"));
	assert.deepEqual(warns.map((l) => l.split(" — ")[1]), [`${md}:2: ~/.claude/projects/<slug>/memory`, `${md}:5: /Users/x/.claude/projects/-Users-x/memory`]);
	const c = checks({ root: memRoot }).find((x) => x.name === "codex-agents-md-paths")!;
	assert.equal(c.ok, true);
	assert.equal(c.warn, true);
	assert.match(c.detail!, /AGENTS\.md:2: .*AGENTS\.md:5: /);
	writeFileSync(md, after.replace(user, "# notes\n"));
	const clean = checks({ root: memRoot }).find((x) => x.name === "codex-agents-md-paths")!;
	assert.equal(clean.detail, undefined);
	assert.equal(clean.warn, undefined);
	restore(prev);
});
