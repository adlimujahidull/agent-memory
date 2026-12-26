import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Spawn the BUILT CLI (dist), never src — the standing copyBin/dist ruling. */
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const CODEX_HOOK = process.platform === "win32" ? "session-start-codex.cmd" : "session-start-codex.sh";

function t() {
	const home = mkdtempSync(join(tmpdir(), "hm-remove-"));
	// Seed all three harness homes so detect() finds them.
	mkdirSync(join(home, ".claude"), { recursive: true });
	mkdirSync(join(home, ".codex"), { recursive: true });
	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	const root = join(home, ".agent-memory");
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	return { home, root, env };
}

/** Install all three harnesses, seed a per-project memory home, return handles. */
function installAll() {
	const { home, root, env, memHome } = (() => {
		const h = t();
		return { ...h, memHome: join(h.root, "projects", "testproj", "memory") };
	})();
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `init failed: ${r.stderr}`);
	// Seed a per-project memory home — must survive remove untouched.
	mkdirSync(memHome, { recursive: true });
	writeFileSync(join(memHome, "MEMORY.md"), "# testproj memory\n", "utf-8");
	return { home, root, env, memHome };
}

test("remove unwires all three, keeps manifest+bin+memory homes, exits 0; second run is a no-op", () => {
	const { home, root, env, memHome } = installAll();
	const memoryBefore = readFileSync(join(memHome, "MEMORY.md"), "utf-8");

	// Sanity: everything is wired before remove.
	assert.ok(readFileSync(join(home, ".claude", "settings.json"), "utf-8").includes("session-start"));
	assert.ok(existsSync(join(home, ".claude", "commands", "memory-audit.md")));
	assert.ok(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf-8").includes("<!-- BEGIN agent-memory -->"));
	assert.ok(readFileSync(join(home, ".codex", "hooks.json"), "utf-8").includes(CODEX_HOOK));
	assert.ok(readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8").includes("# BEGIN agent-memory"));
	assert.ok(existsSync(join(home, ".codex", "prompts", "memory.md")));
	assert.ok(existsSync(join(home, ".config", "opencode", "plugins", "agent-memory.ts")));

	const r = spawnSync(process.execPath, [CLI, "remove"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove failed: ${r.stderr}`);
	assert.ok(r.stdout.includes(`memory homes kept under ${root}`));

	// claude-code unwired
	const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf-8")) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
	assert.ok(!settings.hooks.SessionStart.some((g) => g.hooks.some((h) => /bin[/\\]cli\.js".*session-start/.test(h.command))), "settings hook entry still present");
	assert.equal(existsSync(join(home, ".claude", "commands", "memory-audit.md")), false, "memory-audit.md not removed");
	const claudeMd = readFileSync(join(home, ".claude", "CLAUDE.md"), "utf-8");
	assert.ok(!claudeMd.includes("<!-- BEGIN agent-memory -->"), "CLAUDE.md block still present");

	// codex unwired
	assert.equal(existsSync(join(home, ".codex", "hooks.json")), false, "codex hooks.json entry still present");
	const agentsMd = readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8");
	assert.ok(!agentsMd.includes("# BEGIN agent-memory"), "AGENTS.md section still present");
	// prompt: we installed it (no user backup in manifest) → deleted
	assert.equal(existsSync(join(home, ".codex", "prompts", "memory.md")), false, "codex prompt not removed");

	// opencode plugin gone
	assert.equal(existsSync(join(home, ".config", "opencode", "plugins", "agent-memory.ts")), false, "opencode plugin not removed");

	// manifest retains all three records, each tombstoned with removedAt
	const manifest = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf-8"));
	for (const k of ["claude-code", "codex", "opencode"]) {
		assert.ok(manifest.harnesses[k], `manifest lost ${k}`);
		assert.equal(typeof manifest.harnesses[k].removedAt, "string", `${k} missing removedAt`);
	}

	// memory homes untouched, bin/ retained
	assert.equal(readFileSync(join(memHome, "MEMORY.md"), "utf-8"), memoryBefore);
	assert.equal(existsSync(join(root, "bin", "cli.js")), true, "bin/cli.js not retained");
	assert.equal(existsSync(join(root, "bin", CODEX_HOOK)), true, `bin/${CODEX_HOOK} not retained`);

	// Second remove: exit 0, no-op.
	const r2 = spawnSync(process.execPath, [CLI, "remove"], { env, encoding: "utf-8" });
	assert.equal(r2.status, 0, `second remove failed: ${r2.stderr}`);
	const manifest2 = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf-8"));
	for (const k of ["claude-code", "codex", "opencode"]) {
		assert.ok(manifest2.harnesses[k], `second remove lost ${k}`);
		assert.equal(typeof manifest2.harnesses[k].removedAt, "string", `${k} missing removedAt after second remove`);
	}
});

test("remove --harnesses filters to the named harnesses only", () => {
	const { home, root, env } = t();
	const r0 = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r0.status, 0, `init failed: ${r0.stderr}`);

	const r = spawnSync(process.execPath, [CLI, "remove", "--harnesses=codex"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove failed: ${r.stderr}`);

	// codex unwired, others untouched
	assert.equal(existsSync(join(home, ".codex", "hooks.json")), false);
	assert.ok(readFileSync(join(home, ".claude", "settings.json"), "utf-8").includes("session-start"));
	assert.ok(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf-8").includes("<!-- BEGIN agent-memory -->"));
	assert.ok(existsSync(join(home, ".config", "opencode", "plugins", "agent-memory.ts")));
	const manifest = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf-8"));
	assert.equal(typeof manifest.harnesses.codex.removedAt, "string");
	assert.equal(manifest.harnesses["claude-code"].removedAt, undefined);
	assert.equal(manifest.harnesses.opencode.removedAt, undefined);
});

test("remove --purge-home refuses an unrecognized root (unexpected entries), even with --i-know", () => {
	const { root, env, memHome } = installAll();
	// A stray top-level entry: the root no longer looks like an agent-memory
	// root, so a recursive rmSync -rf must NOT run.
	writeFileSync(join(root, "stray.txt"), "junk\n", "utf-8");

	const r = spawnSync(process.execPath, [CLI, "remove", "--purge-home", "--i-know"], { env, encoding: "utf-8" });
	assert.equal(r.status, 1, `purge of an unrecognized root should fail: ${r.stdout}`);
	assert.ok(r.stderr.includes("refusing"), `no refusal message: ${r.stdout}\n${r.stderr}`);
	assert.ok(r.stderr.includes("stray.txt"), `unexpected entry not named in the refusal: ${r.stderr}`);
	// nothing was purged
	assert.equal(existsSync(join(root, "bin")), true, "bin/ purged despite refusal");
	assert.equal(existsSync(join(root, "stray.txt")), true, "stray entry purged despite refusal");
	assert.equal(readFileSync(join(memHome, "MEMORY.md"), "utf-8"), "# testproj memory\n", "memory home touched");
});

test("remove --purge-home refuses a root outside the user's home dir, even with --i-know", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-remove-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const outside = mkdtempSync(join(tmpdir(), "hm-outside-"));
	// a plausible-looking root NOT under HOME, with a manifest so remove runs
	mkdirSync(join(outside, "projects", "-p", "memory"), { recursive: true });
	writeFileSync(join(outside, "projects", "-p", "memory", "MEMORY.md"), "# keep me\n", "utf-8");
	writeFileSync(
		join(outside, "install-manifest.json"),
		JSON.stringify({ version: 1, installedAt: "2026-01-01T00:00:00Z", migrations: [], harnesses: { "claude-code": { files: [], edits: [] } } }),
		"utf-8",
	);
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: outside };
	const r = spawnSync(process.execPath, [CLI, "remove", "--purge-home", "--i-know"], { env, encoding: "utf-8" });
	assert.equal(r.status, 1, `purge outside the home dir should fail: ${r.stdout}`);
	assert.ok(r.stderr.includes("not under your home directory"), `no under-home refusal: ${r.stderr}`);
	assert.equal(readFileSync(join(outside, "projects", "-p", "memory", "MEMORY.md"), "utf-8"), "# keep me\n", "memory home touched");
});

test("remove --purge-home without --i-know is a dry run; with --i-know it deletes bin/+assets/ and keeps manifest + memory homes", () => {
	const { root, env, memHome } = installAll();

	// Dry run: prints what WOULD be deleted, deletes nothing, exits non-zero.
	const dry = spawnSync(process.execPath, [CLI, "remove", "--purge-home"], { env, encoding: "utf-8" });
	assert.equal(dry.status, 1, `dry-run purge should not exit 0: ${dry.stdout}`);
	assert.ok(dry.stdout.includes("would remove"), `no would-remove preview: ${dry.stdout}`);
	assert.ok(dry.stdout.includes("bin"), `preview missing bin/: ${dry.stdout}`);
	assert.ok(dry.stdout.includes("--i-know"), `no --i-know hint: ${dry.stdout}`);
	assert.equal(existsSync(join(root, "bin")), true, "bin/ purged without --i-know");

	// Actual purge: bin/ and assets/ gone; manifest + ALL memory homes kept.
	const r = spawnSync(process.execPath, [CLI, "remove", "--purge-home", "--i-know"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove --purge-home --i-know failed: ${r.stderr}`);
	assert.equal(existsSync(join(root, "bin")), false, "bin/ not purged");
	assert.equal(existsSync(join(root, "assets")), false, "assets/ not purged");
	assert.equal(existsSync(join(root, "install-manifest.json")), true, "manifest purged");
	assert.equal(readFileSync(join(memHome, "MEMORY.md"), "utf-8"), "# testproj memory\n", "memory home touched");
	assert.ok(r.stdout.includes("install-manifest.json"), `kept-list missing manifest: ${r.stdout}`);
	assert.ok(r.stdout.includes("memory homes"), `kept-list missing memory homes: ${r.stdout}`);
});

test("remove exits 0 (no-op) when the manifest lists no harnesses", () => {
	const { root, env } = t();
	const r = spawnSync(process.execPath, [CLI, "remove"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove on empty manifest failed: ${r.stderr}`);
	// No manifest was fabricated by a bare remove.
	assert.equal(existsSync(join(root, "install-manifest.json")), false);
});

test("remove refuses a corrupt manifest (bare and --harnesses forms), exit 1, and leaves it byte-identical", () => {
	const { root, env } = t();
	mkdirSync(root, { recursive: true });
	const manifest = join(root, "install-manifest.json");
	writeFileSync(manifest, "{ not valid json", "utf-8");
	for (const args of [["remove"], ["remove", "--harnesses=opencode"]]) {
		const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf-8" });
		assert.equal(r.status, 1, `"${args.join(" ")}" should refuse a corrupt manifest: ${r.stdout}`);
		assert.ok(r.stderr.includes("corrupt"), `no corrupt-manifest error for "${args.join(" ")}": ${r.stderr}`);
		assert.equal(readFileSync(manifest, "utf-8"), "{ not valid json", `"${args.join(" ")}" rewrote the manifest`);
	}
});

test("remove --purge-home still purges when the manifest lists no harnesses", () => {
	const { root, env } = t();
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(root, "bin", "cli.js"), "// bin\n", "utf-8");
	writeFileSync(
		join(root, "install-manifest.json"),
		JSON.stringify({ version: 1, installedAt: "2026-01-01T00:00:00Z", migrations: [], harnesses: {} }),
		"utf-8",
	);
	const r = spawnSync(process.execPath, [CLI, "remove", "--purge-home", "--i-know"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove --purge-home failed: ${r.stdout}\n${r.stderr}`);
	assert.equal(existsSync(join(root, "bin")), false, "bin/ not purged when no harnesses are listed");
});

test("remove --purge-home keeps global/memory and removes debug.log* alongside bin/+assets/", () => {
	const { root, env, memHome } = installAll();
	const globalDir = join(root, "global", "memory");
	mkdirSync(globalDir, { recursive: true });
	writeFileSync(join(globalDir, "MEMORY.md"), "# global memory\n", "utf-8");
	writeFileSync(join(root, "debug.log"), '{"event":"capture"}\n', "utf-8");
	writeFileSync(join(root, "debug.log.1"), '{"event":"handoff"}\n', "utf-8");

	const dry = spawnSync(process.execPath, [CLI, "remove", "--purge-home"], { env, encoding: "utf-8" });
	assert.equal(dry.status, 1);
	assert.ok(dry.stdout.includes("would remove"));
	assert.ok(dry.stdout.includes("debug.log"));
	assert.equal(existsSync(join(root, "debug.log")), true);

	const r = spawnSync(process.execPath, [CLI, "remove", "--purge-home", "--i-know"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove --purge-home --i-know failed: ${r.stdout}\n${r.stderr}`);
	assert.equal(existsSync(join(root, "bin")), false);
	assert.equal(existsSync(join(root, "assets")), false);
	assert.equal(existsSync(join(root, "debug.log")), false);
	assert.equal(existsSync(join(root, "debug.log.1")), false);
	assert.equal(readFileSync(join(memHome, "MEMORY.md"), "utf-8"), "# testproj memory\n");
	assert.equal(readFileSync(join(globalDir, "MEMORY.md"), "utf-8"), "# global memory\n");
});
