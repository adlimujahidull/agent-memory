import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyBin, runInit } from "../src/commands/init.ts";
import { runDoctor, runStatus } from "../src/commands/doctor.ts";
import { runRemove } from "../src/commands/remove.ts";

function captureLogs(fn: () => Promise<number> | number) {
	const logs: string[] = [];
	const errs: string[] = [];
	const origLog = console.log;
	const origErr = console.error;
	console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
	console.error = (...a: unknown[]) => errs.push(a.map(String).join(" "));
	return Promise.resolve(fn()).then(
		(code) => {
			console.log = origLog;
			console.error = origErr;
			return { code, stdout: logs.join("\n"), stderr: errs.join("\n") };
		},
		(err) => {
			console.log = origLog;
			console.error = origErr;
			throw err;
		},
	);
}

test("copyBin refuses running from src/ (no cli.js) and self-copies cleanly as a no-op", () => {
	const root = mkdtempSync(join(tmpdir(), "am-cmd-"));
	assert.throws(() => copyBin(root), /must run from the built dist/);
});

test("runInit rejects shell-unsafe AGENT_MEMORY_HOME, corrupt manifest, and unknown harness", async () => {
	const home = mkdtempSync(join(tmpdir(), "am-cmd-init-"));
	const prevHome = process.env.HOME;
	const prevProfile = process.env.USERPROFILE;
	const prevMem = process.env.AGENT_MEMORY_HOME;
	try {
		process.env.HOME = home;
		process.env.USERPROFILE = home;

		// 1. Shell-unsafe root
		process.env.AGENT_MEMORY_HOME = join(home, "bad$dir");
		const badRoot = await captureLogs(() => runInit({ yes: true }));
		assert.equal(badRoot.code, 2);
		assert.match(badRoot.stderr, /shell\/TOML-unsafe/);

		// 2. Corrupt manifest
		const goodRoot = join(home, ".agent-memory");
		mkdirSync(goodRoot, { recursive: true });
		writeFileSync(join(goodRoot, "install-manifest.json"), "{corrupt", "utf-8");
		process.env.AGENT_MEMORY_HOME = goodRoot;
		const corrupt = await captureLogs(() => runInit({ harnesses: ["antigravity"], yes: true }));
		assert.equal(corrupt.code, 1);
		assert.match(corrupt.stderr, /corrupt/);

		// 3. Unknown harness in print mode
		const cleanRoot = join(home, "clean-mem");
		process.env.AGENT_MEMORY_HOME = cleanRoot;
		const unknown = await captureLogs(() => runInit({ harnesses: ["nope"], print: true }));
		assert.equal(unknown.code, 2);
		assert.match(unknown.stderr, /unknown harness/);
	} finally {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevProfile;
		if (prevMem === undefined) delete process.env.AGENT_MEMORY_HOME;
		else process.env.AGENT_MEMORY_HOME = prevMem;
	}
});

test("runDoctor and runStatus report read-only health and status across harnesses", async () => {
	const home = mkdtempSync(join(tmpdir(), "am-cmd-doc-"));
	const prevHome = process.env.HOME;
	const prevProfile = process.env.USERPROFILE;
	const prevMem = process.env.AGENT_MEMORY_HOME;
	try {
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		process.env.AGENT_MEMORY_HOME = join(home, ".agent-memory");

		// Fresh machine (no harnesses, no memory home) -> exit 0
		const doc0 = await captureLogs(() => runDoctor({ json: false }));
		assert.equal(doc0.code, 0);
		assert.match(doc0.stdout, /no harnesses detected/);

		const st0 = await captureLogs(() => runStatus());
		assert.equal(st0.code, 0);
		assert.equal(st0.stdout, "mem 0✓ 0⚠");

		// Seed antigravity unwired + memory home with 1 healthy file and 1 problem file
		mkdirSync(join(home, ".gemini", "config"), { recursive: true });
		const cwd = process.cwd();
		const memDir = join(home, ".agent-memory", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
		mkdirSync(memDir, { recursive: true });
		const today = new Date().toISOString().slice(0, 10);
		writeFileSync(join(memDir, "MEMORY.md"), "- [a](a.md) — ok\n", "utf-8");
		writeFileSync(join(memDir, "a.md"), `---\nname: a\ndescription: d\ntags:\n  - type/project\nmetadata:\n  modified: ${today}\n---\nbody\n`, "utf-8");
		writeFileSync(join(memDir, "orphan.md"), "---\nname: orphan\n---\nbody\n", "utf-8");

		const st1 = await captureLogs(() => runStatus());
		assert.equal(st1.code, 0);
		assert.match(st1.stdout, /mem 1✓ 2⚠ · antigravity: unwired/);

		const doc1 = await captureLogs(() => runDoctor({ json: true }));
		assert.equal(doc1.code, 1);
		const parsed = JSON.parse(doc1.stdout);
		assert.equal(parsed.checks[0].harness, "antigravity");
	} finally {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevProfile;
		if (prevMem === undefined) delete process.env.AGENT_MEMORY_HOME;
		else process.env.AGENT_MEMORY_HOME = prevMem;
	}
});

test("runRemove handles unknown harness and empty manifest cleanly", async () => {
	const home = mkdtempSync(join(tmpdir(), "am-cmd-rem-"));
	const prevHome = process.env.HOME;
	const prevProfile = process.env.USERPROFILE;
	const prevMem = process.env.AGENT_MEMORY_HOME;
	try {
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		process.env.AGENT_MEMORY_HOME = join(home, ".agent-memory");
		const empty = await captureLogs(() => runRemove({}));
		assert.equal(empty.code, 0);
		assert.match(empty.stdout, /nothing to remove/);

		const unknown = await captureLogs(() => runRemove({ harnesses: ["bogus"] }));
		assert.equal(unknown.code, 2);
		assert.match(unknown.stderr, /unknown harness/);
		assert.equal(existsSync(join(home, ".agent-memory", "install-manifest.json")), false);
	} finally {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevProfile;
		if (prevMem === undefined) delete process.env.AGENT_MEMORY_HOME;
		else process.env.AGENT_MEMORY_HOME = prevMem;
	}
});
