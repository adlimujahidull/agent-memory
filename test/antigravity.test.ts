import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	captureCommand,
	checks,
	detect,
	handoffCommand,
	install,
	preInvocationCommand,
	remove,
	sessionStartCommand,
} from "../src/harnesses/antigravity.ts";
import { nodeBin } from "../src/core/nodebin.ts";
import { slug } from "../src/core/paths.ts";

function t() {
	const home = mkdtempSync(join(tmpdir(), "hm-agy-"));
	const prev = process.env.HOME;
	const prevProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	return { home, prev, prevProfile };
}
function restore(prev: string | undefined, prevProfile?: string | undefined) {
	if (prev === undefined) delete process.env.HOME;
	else process.env.HOME = prev;
	if (prevProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = prevProfile;
}

test("detect requires ~/.gemini/{config,antigravity*}", () => {
	const { home, prev } = t();
	try {
		assert.equal(detect(), false);
		mkdirSync(join(home, ".gemini"), { recursive: true });
		assert.equal(detect(), false, "bare ~/.gemini (e.g. Gemini CLI) must not trigger antigravity detect");
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		assert.equal(detect(), true);
	} finally {
		restore(prev);
	}
});

test("install wires hooks.json + skill file + GEMINI.md block idempotently, preserving foreign hooks and rules", () => {
	const { home, prev } = t();
	try {
		const cfgDir = join(home, ".gemini", "config");
		mkdirSync(cfgDir, { recursive: true });
		const hooksPath = join(cfgDir, "hooks.json");
		const foreign = {
			"orca-status": { Stop: [{ type: "command", command: "orca stop", timeout: 10 }] },
		};
		writeFileSync(hooksPath, JSON.stringify(foreign, null, 2) + "\n", "utf-8");
		const geminiMdPath = join(home, ".gemini", "GEMINI.md");
		writeFileSync(geminiMdPath, "# User global rules\n\nKeep me intact.\n", "utf-8");

		const memRoot = join(home, ".agent-memory");
		const r1 = install({ root: memRoot });
		assert.ok(r1.lines.length > 0);

		const hooks = JSON.parse(readFileSync(hooksPath, "utf-8"));
		assert.deepEqual(hooks["orca-status"], foreign["orca-status"]);
		assert.equal(hooks["agent-memory"].SessionStart[0].command, sessionStartCommand(memRoot));
		assert.equal(hooks["agent-memory"].PreInvocation[0].command, preInvocationCommand(memRoot));
		assert.equal(hooks["agent-memory"].PostToolUse[0].matcher, "run_command");
		assert.equal(hooks["agent-memory"].PostToolUse[0].hooks[0].command, captureCommand(memRoot));
		assert.equal(hooks["agent-memory"].Stop[0].command, handoffCommand(memRoot));

		const skill = join(cfgDir, "skills", "agent-memory-audit", "SKILL.md");
		assert.ok(existsSync(skill));
		assert.ok(readFileSync(skill, "utf-8").includes("name: agent-memory-audit"));

		const md = readFileSync(geminiMdPath, "utf-8");
		assert.ok(md.includes("Keep me intact."));
		assert.ok(md.includes("<!-- BEGIN agent-memory -->"));
		assert.ok(md.includes(memRoot));

		// Idempotent second run
		const hooksBefore = readFileSync(hooksPath, "utf-8");
		const mdBefore = readFileSync(geminiMdPath, "utf-8");
		install({ root: memRoot });
		assert.equal(readFileSync(hooksPath, "utf-8"), hooksBefore);
		assert.equal(readFileSync(geminiMdPath, "utf-8"), mdBefore);
	} finally {
		restore(prev);
	}
});

test("install backs up pre-existing SKILL.md and remove restores it; created files are deleted", () => {
	const { home, prev } = t();
	try {
		const skillDir = join(home, ".gemini", "config", "skills", "agent-memory-audit");
		mkdirSync(skillDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(skillFile, "# custom user skill\n", "utf-8");
		const memRoot = join(home, ".agent-memory");

		install({ root: memRoot });
		assert.ok(readFileSync(skillFile, "utf-8").includes("audit"));
		const bak = readdirSync(skillDir).find((f) => f.startsWith("SKILL.md.bak-"));
		assert.ok(bak, "expected backup of pre-existing SKILL.md");

		remove({ root: memRoot });
		assert.equal(readFileSync(skillFile, "utf-8"), "# custom user skill\n");
	} finally {
		restore(prev);
	}
});

test("remove unwires hooks.json, deletes created SKILL.md, excises GEMINI.md block, and preserves foreign content", () => {
	const { home, prev } = t();
	try {
		const cfgDir = join(home, ".gemini", "config");
		mkdirSync(cfgDir, { recursive: true });
		const hooksPath = join(cfgDir, "hooks.json");
		writeFileSync(hooksPath, JSON.stringify({ other: { Stop: [] } }, null, 2), "utf-8");
		const geminiMdPath = join(home, ".gemini", "GEMINI.md");
		writeFileSync(geminiMdPath, "# Top\n", "utf-8");
		const memRoot = join(home, ".agent-memory");

		install({ root: memRoot });
		remove({ root: memRoot });

		const hooks = JSON.parse(readFileSync(hooksPath, "utf-8"));
		assert.equal("agent-memory" in hooks, false);
		assert.deepEqual(hooks.other, { Stop: [] });
		assert.equal(existsSync(join(cfgDir, "skills", "agent-memory-audit", "SKILL.md")), false);
		assert.equal(readFileSync(geminiMdPath, "utf-8").trim(), "# Top");
	} finally {
		restore(prev);
	}
});

test("remove deletes hooks.json when agent-memory was the only entry", () => {
	const { home, prev } = t();
	try {
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const memRoot = join(home, ".agent-memory");
		install({ root: memRoot });
		const hooksPath = join(home, ".gemini", "config", "hooks.json");
		assert.ok(existsSync(hooksPath));
		remove({ root: memRoot });
		assert.equal(existsSync(hooksPath), false);
	} finally {
		restore(prev);
	}
});

test("re-init with a different AGENT_MEMORY_HOME re-bakes commands and GEMINI.md block", () => {
	const { home, prev } = t();
	try {
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const rootA = join(home, "mem-a");
		const rootB = join(home, "mem-b");
		install({ root: rootA });
		install({ root: rootB });
		const hooks = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf-8"));
		assert.ok(hooks["agent-memory"].SessionStart[0].command.includes(rootB));
		assert.ok(!hooks["agent-memory"].SessionStart[0].command.includes(rootA));
		const md = readFileSync(join(home, ".gemini", "GEMINI.md"), "utf-8");
		assert.ok(md.includes(rootB));
		assert.ok(!md.includes(rootA));
	} finally {
		restore(prev);
	}
});

test("install refuses corrupt or non-object hooks.json and dangling BEGIN marker in GEMINI.md", () => {
	const { home, prev } = t();
	try {
		const cfgDir = join(home, ".gemini", "config");
		mkdirSync(cfgDir, { recursive: true });
		const hooksPath = join(cfgDir, "hooks.json");
		writeFileSync(hooksPath, "[1, 2, 3]", "utf-8");
		const memRoot = join(home, ".agent-memory");
		assert.throws(() => install({ root: memRoot }), /JSON object/);
		assert.equal(readFileSync(hooksPath, "utf-8"), "[1, 2, 3]");

		writeFileSync(hooksPath, "{}", "utf-8");
		const mdPath = join(home, ".gemini", "GEMINI.md");
		writeFileSync(mdPath, "<!-- BEGIN agent-memory -->\norphan\n", "utf-8");
		assert.throws(() => install({ root: memRoot }));
		assert.ok(readFileSync(mdPath, "utf-8").includes("orphan"));
	} finally {
		restore(prev);
	}
});

test("checks report healthy after install and flag broken wiring", () => {
	const { home, prev } = t();
	try {
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const memRoot = join(home, ".agent-memory");
		install({ root: memRoot });
		const healthy = checks({ root: memRoot });
		assert.ok(healthy.every((c) => c.ok), `unexpected failure: ${JSON.stringify(healthy)}`);

		// Break hooks.json (empty object)
		writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{}", "utf-8");
		const broken = checks({ root: memRoot });
		assert.equal(broken.find((c) => c.name === "hooks-json")?.ok, false);

		// Missing PreInvocation specifically must also fail checks()
		install({ root: memRoot });
		const hooksPath = join(home, ".gemini", "config", "hooks.json");
		const hooksObj = JSON.parse(readFileSync(hooksPath, "utf-8"));
		delete hooksObj["agent-memory"].PreInvocation;
		writeFileSync(hooksPath, JSON.stringify(hooksObj, null, 2), "utf-8");
		const missingPre = checks({ root: memRoot });
		const hjCheck = missingPre.find((c) => c.name === "hooks-json");
		assert.equal(hjCheck?.ok, false);
		assert.match(hjCheck?.detail ?? "", /PreInvocation/);
	} finally {
		restore(prev);
	}
});

test("commandString bakes nodeBin() and --home=", () => {
	const cmd = sessionStartCommand("/tmp/mem");
	assert.ok(cmd.includes(`"${nodeBin()}"`));
	assert.ok(cmd.includes('--home="/tmp/mem"'));
});

test("checks recognize both new --home= and legacy AGENT_MEMORY_HOME= hook formats", () => {
	const { home, prev, prevProfile } = t();
	try {
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const memRoot = join(home, ".agent-memory");
		install({ root: memRoot });
		const hooksPath = join(home, ".gemini", "config", "hooks.json");
		// Rewrite to legacy AGENT_MEMORY_HOME="..." format with a missing node binary
		const legacy = {
			"agent-memory": {
				SessionStart: [{ type: "command", command: `AGENT_MEMORY_HOME="${memRoot}" "/gone/node" "${join(memRoot, "bin", "cli.js")}" session-start-antigravity` }],
				PreInvocation: [{ type: "command", command: `AGENT_MEMORY_HOME="${memRoot}" "${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" pre-invocation-antigravity` }],
				PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: `AGENT_MEMORY_HOME="${memRoot}" "${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" capture --harness=antigravity` }] }],
				Stop: [{ type: "command", command: `AGENT_MEMORY_HOME="${memRoot}" "${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" handoff --harness=antigravity` }],
			},
		};
		writeFileSync(hooksPath, JSON.stringify(legacy, null, 2), "utf-8");
		const badLegacy = checks({ root: memRoot }).find((c) => c.name === "hooks-json");
		assert.equal(badLegacy?.ok, false);
		assert.match(badLegacy?.detail ?? "", /node binary \/gone\/node no longer exists/);

		// Valid node in legacy format passes
		legacy["agent-memory"].SessionStart[0].command = `AGENT_MEMORY_HOME="${memRoot}" "${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" session-start-antigravity`;
		writeFileSync(hooksPath, JSON.stringify(legacy, null, 2), "utf-8");
		assert.equal(checks({ root: memRoot }).find((c) => c.name === "hooks-json")?.ok, true);
	} finally {
		restore(prev, prevProfile);
	}
});

test("init/doctor/remove CLI support --harnesses=antigravity and --print", () => {
	const { home, prev, prevProfile } = t();
	try {
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const root = join(home, ".agent-memory");
		const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
		const distCli = join(import.meta.dirname, "..", "dist", "cli.js");

		const print = spawnSync(process.execPath, [distCli, "init", "--harnesses=antigravity", "--print"], { env, encoding: "utf-8" });
		assert.equal(print.status, 0, print.stderr);
		assert.ok(print.stdout.includes("session-start-antigravity"));
		assert.ok(print.stdout.includes("PreInvocation"));
		assert.ok(print.stdout.includes("pre-invocation-antigravity"));
		assert.equal(existsSync(join(home, ".gemini", "config", "hooks.json")), false);

		const init = spawnSync(process.execPath, [distCli, "init", "--harnesses=antigravity", "--yes"], { env, encoding: "utf-8" });
		assert.equal(init.status, 0, init.stderr);

		const doc = spawnSync(process.execPath, [distCli, "doctor"], { env, encoding: "utf-8" });
		assert.equal(doc.status, 0, `${doc.stdout}\n${doc.stderr}`);
		assert.ok(doc.stdout.includes("antigravity:"));

		const rem = spawnSync(process.execPath, [distCli, "remove", "--harnesses=antigravity"], { env, encoding: "utf-8" });
		assert.equal(rem.status, 0, rem.stderr);
		assert.equal(existsSync(join(home, ".gemini", "config", "hooks.json")), false);
	} finally {
		restore(prev, prevProfile);
	}
});

test("e2e: wired Antigravity SessionStart/PostToolUse/Stop commands execute against dist cli.js", () => {
	const { home, prev, prevProfile } = t();
	try {
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const root = join(home, ".agent-memory");
		cpSync(join(import.meta.dirname, "..", "dist"), join(root, "bin"), { recursive: true });
		const cwd = join(home, "proj");
		const memDir = join(root, "projects", slug(cwd), "memory");
		mkdirSync(memDir, { recursive: true });
		const today = new Date().toISOString().slice(0, 10);
		writeFileSync(join(memDir, "MEMORY.md"), "# Memory\n", "utf-8");
		writeFileSync(join(memDir, "NOW.md"), `---\nmetadata:\n  modified: ${today}\n---\n# NOW\n`, "utf-8");
		writeFileSync(
			join(memDir, "tools.md"),
			"error: emfile: too many open files at # — fix: raise ulimit -n before the bundler.\n",
			"utf-8",
		);

		install({ root });
		const hooks = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf-8"));
		const ssCmd = hooks["agent-memory"].SessionStart[0].command as string;
		const preCmd = hooks["agent-memory"].PreInvocation[0].command as string;
		const capCmd = hooks["agent-memory"].PostToolUse[0].hooks[0].command as string;
		const stopCmd = hooks["agent-memory"].Stop[0].command as string;
		const cleanEnv: NodeJS.ProcessEnv = process.platform === "win32"
			? { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec }
			: { HOME: home, PATH: "/usr/bin:/bin" };
		const runHook = (cmd: string, input: string) =>
			spawnSync(cmd, { shell: true, env: cleanEnv, input, encoding: "utf-8" });

		// 1. Failing command with recall hit captures scratchpad & queues pending recall
		const capRecall = runHook(
			capCmd,
			JSON.stringify({
				conversationId: "conv-e2e-1",
				cwd,
				toolCall: { id: "t0", name: "run_command", args: { CommandLine: "node build.js" } },
				error: "error: EMFILE: too many open files at 1",
			}),
		);
		assert.equal(capRecall.status, 0, capRecall.stderr);
		assert.deepEqual(JSON.parse(capRecall.stdout), {});

		// 2. PreInvocation consumes pending recall and returns injectSteps
		const pre = runHook(preCmd, JSON.stringify({ conversationId: "conv-e2e-1", cwd }));
		assert.equal(pre.status, 0, pre.stderr);
		const preOut = JSON.parse(pre.stdout);
		assert.match(preOut.injectSteps[0].systemMessage.systemMessage, /Known fix/);

		// 3. Subsequent success for node build.js resolves that failure
		const capOk = runHook(
			capCmd,
			JSON.stringify({
				conversationId: "conv-e2e-1",
				cwd,
				toolCall: { id: "t0b", name: "run_command", args: { CommandLine: "node build.js" } },
				toolResponse: { exitCode: 0 },
			}),
		);
		assert.equal(capOk.status, 0, capOk.stderr);
		assert.deepEqual(JSON.parse(capOk.stdout), {});

		// 4. Another failing command remains unresolved
		const cap = runHook(
			capCmd,
			JSON.stringify({
				conversationId: "conv-e2e-1",
				cwd,
				toolCall: { id: "t1", name: "run_command", args: { CommandLine: "npm test" } },
				error: "exit status 1",
			}),
		);
		assert.equal(cap.status, 0, cap.stderr);
		assert.deepEqual(JSON.parse(cap.stdout), {});
		assert.ok(existsSync(join(memDir, "scratchpad", "conv-e2e-1.md")));

		const stop = runHook(
			stopCmd,
			JSON.stringify({ conversationId: "conv-e2e-1", cwd, terminationReason: "NO_TOOL_CALL" }),
		);
		assert.equal(stop.status, 0, stop.stderr);
		assert.deepEqual(JSON.parse(stop.stdout), {});
		const handoffFiles = readdirSync(join(memDir, "handoffs")).filter((n) => n.endsWith(".md"));
		assert.equal(handoffFiles.length, 1);
		assert.match(readFileSync(join(memDir, "handoffs", handoffFiles[0]), "utf-8"), /^unresolved: 1$/m);

		const ss = runHook(ssCmd, JSON.stringify({ conversationId: "conv-e2e-2", cwd }));
		assert.equal(ss.status, 0, ss.stderr);
		const ssOut = JSON.parse(ss.stdout);
		assert.match(ssOut.injectSteps[0].systemMessage.systemMessage, /unresolved failure/);
	} finally {
		restore(prev, prevProfile);
	}
});
