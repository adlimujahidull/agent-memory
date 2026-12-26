import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalProjectDir, slug } from "../src/core/paths.ts";

/** Spawn the BUILT CLI (dist), never src — standing ruling. */
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function t() {
	const home = mkdtempSync(join(tmpdir(), "hm-doctor-"));
	// Seed all three harness homes so detect() finds them.
	mkdirSync(join(home, ".claude"), { recursive: true });
	mkdirSync(join(home, ".codex"), { recursive: true });
	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	const root = join(home, ".agent-memory");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	return { home, root, env };
}

function initAll(env: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
}

/** Seed a healthy memory home for `cwd` under AGENT_MEMORY_HOME. */
function seedMemory(root: string, cwd: string): void {
	const dir = join(root, "projects", slug(canonicalProjectDir(cwd)), "memory");
	mkdirSync(dir, { recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(dir, "MEMORY.md"), `# Memory\n\n- [NOW.md](NOW.md)\n- [notes.md](notes.md)\n`, "utf-8");
	writeFileSync(join(dir, "NOW.md"), `---\nmetadata:\n  modified: ${today}\n---\n\n# NOW\n`, "utf-8");
	writeFileSync(join(dir, "notes.md"), `---\nmetadata:\n  modified: ${today}\n  tags:\n    - type/project\n---\n\nnotes\n`, "utf-8");
}

test("doctor: healthy seeded case exits 0", () => {
	const { env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);
	seedMemory(env.AGENT_MEMORY_HOME!, process.cwd());
	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `doctor failed: ${r.stdout}\n${r.stderr}`);
	assert.ok(r.stdout.includes("all healthy"), `expected healthy verdict, got: ${r.stdout}`);
});

test("doctor: no memory home is a WARNING, not an error (exit 0)", () => {
	const { env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);
	// init now creates the cwd's memory home; delete it to exercise the
	// missing-home path (e.g. the user removed the directory after install).
	rmSync(join(env.AGENT_MEMORY_HOME!, "projects", slug(canonicalProjectDir(process.cwd())), "memory"), { recursive: true });
	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `doctor should pass on a fresh machine: ${r.stdout}`);
	assert.ok(r.stdout.includes("no memory home for this directory"), `expected warning, got: ${r.stdout}`);
});

test("doctor: existing-but-unreadable memory home is a PROBLEM (exit 1)", { skip: process.platform === "win32" }, () => {
	const { env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);
	// Seed a memory home for cwd, then make it unreadable.
	const dir = join(env.AGENT_MEMORY_HOME!, "projects", slug(canonicalProjectDir(process.cwd())), "memory");
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o000);
	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	chmodSync(dir, 0o755); // restore so the temp dir stays removable
	assert.equal(r.status, 1, `expected exit 1 for an unreadable home, got: ${r.status}\n${r.stdout}`);
	assert.ok(r.stdout.includes("cannot read"), `expected unreadable-home warning, got: ${r.stdout}`);
});

test("doctor: broken settings-hook → exit 1 with failing check named settings-hook", () => {
	const { home, env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);

	// Break it: remove our SessionStart hook entry from settings.json.
	const p = join(home, ".claude", "settings.json");
	const settings = JSON.parse(readFileSync(p, "utf-8")) as {
		hooks: { SessionStart: { hooks: { command: string }[] }[] };
	};
	settings.hooks.SessionStart = settings.hooks.SessionStart.filter(
		(g) => !g.hooks.some((h) => /bin[/\\]cli\.js".*session-start/.test(h.command)),
	);
	writeFileSync(p, JSON.stringify(settings, null, 2) + "\n", "utf-8");

	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.equal(r.status, 1, `expected exit 1, got: ${r.status}\n${r.stdout}`);
	assert.ok(r.stdout.includes("settings-hook"), `expected settings-hook check in output: ${r.stdout}`);
});

test("doctor --json: parses and has audit/checks/migrations keys", () => {
	const { env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);
	const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `doctor --json failed: ${r.stdout}\n${r.stderr}`);
	const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
	for (const key of ["audit", "checks", "migrations"]) assert.ok(key in parsed, `missing key: ${key}`);
	assert.ok(Array.isArray(parsed.checks));
	const migrations = parsed.migrations as { pending: unknown[]; errors: unknown[] };
	assert.ok(Array.isArray(migrations.pending) && Array.isArray(migrations.errors));
	assert.deepEqual(parsed.pointers, []); // control: a healthy home has no pointer advisories
});

test("doctor --json flags pointer topics whose source is missing or newer", () => {
	const { root, env } = t();
	assert.equal(initAll(env).status, 0);
	// doctor audits the home for the CURRENT cwd — seed for that, not an arbitrary path.
	const cwd = process.cwd();
	const dir = join(root, "projects", slug(canonicalProjectDir(cwd)), "memory");
	seedMemory(root, cwd);
	const today = new Date().toISOString().slice(0, 10);
	// Case 1: source file gone (TTL-rotated)
	writeFileSync(join(dir, "stale-a.md"), `---\nname: a\ndescription: d\ntags:\n  - type/project\nmetadata:\n  type: project\n  modified: ${today}\nsource: scratchpad/gone.md\n---\n\nbody\n`, "utf-8");
	// Case 2: source strictly newer than the topic's modified DAY. The source
	// mtime is TOMORROW so `source-newer` fires deterministically; a same-day
	// promotion must not nag (control below).
	mkdirSync(join(dir, "scratchpad"), { recursive: true });
	const src = join(dir, "scratchpad", "fresh.md");
	writeFileSync(src, "x\n", "utf-8");
	const d = new Date(Date.now() + 86_400_000);
	utimesSync(src, d, d);
	writeFileSync(join(dir, "stale-b.md"), `---\nname: b\ndescription: d\ntags:\n  - type/project\nmetadata:\n  type: project\n  modified: ${today}\nsource: scratchpad/fresh.md\n---\n\nbody\n`, "utf-8");
	// Control: same-day promotion (source mtime now, topic dated today) is the
	// main flow — doctor must NOT nag source-newer for it.
	const same = join(dir, "scratchpad", "today.md");
	writeFileSync(same, "x\n", "utf-8");
	utimesSync(same, new Date(), new Date());
	writeFileSync(join(dir, "stale-c.md"), `---\nname: c\ndescription: d\ntags:\n  - type/project\nmetadata:\n  type: project\n  modified: ${today}\nsource: scratchpad/today.md\n---\n\nbody\n`, "utf-8");
	// Keep the audit healthy: index both topics so exit code is unaffected by them.
	appendFileSync(join(dir, "MEMORY.md"), "- [a](stale-a.md) — a. Read when: a.\n- [b](stale-b.md) — b. Read when: b.\n- [c](stale-c.md) — c. Read when: c.\n", "utf-8");
	const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, r.stderr);
	const j = JSON.parse(r.stdout) as { pointers: { file: string; issue: string }[] };
	assert.ok(j.pointers.some((p) => p.file === "stale-a.md" && p.issue === "source-missing"));
	assert.ok(j.pointers.some((p) => p.file === "stale-b.md" && p.issue === "source-newer"));
	assert.ok(!j.pointers.some((p) => p.file === "stale-c.md"), `same-day promotion must not nag: ${JSON.stringify(j.pointers)}`);
});

test("status: one line, exit 0", () => {
	const { env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);
	const r = spawnSync(process.execPath, [CLI, "status"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `status failed: ${r.stdout}\n${r.stderr}`);
	const lines = r.stdout.trim().split("\n");
	assert.equal(lines.length, 1, `expected one line, got: ${JSON.stringify(lines)}`);
	assert.ok(lines[0].startsWith("mem "), `expected mem prefix: ${lines[0]}`);
	for (const h of ["claude-code:", "codex:", "opencode:"]) {
		assert.ok(lines[0].includes(h), `expected ${h} in status line: ${lines[0]}`);
	}
});

const scratchEntry = (sig: string) => `## 2026-10-07T10:00:00Z · bash · unknown\n- sig: ${sig}\n- count: 1\n- last: t\n- cwd: /x · branch: main\n- tail:\n  \`\`\`\n  boom\n  \`\`\`\n`;

test("doctor: lesson candidates are advisory (text + JSON), exit code unchanged", () => {
	const { env } = t();
	const init = initAll(env);
	assert.equal(init.status, 0, `init failed: ${init.stderr}`);
	seedMemory(env.AGENT_MEMORY_HOME!, process.cwd());
	const dir = join(env.AGENT_MEMORY_HOME!, "projects", slug(canonicalProjectDir(process.cwd())), "memory");
	mkdirSync(join(dir, "scratchpad"), { recursive: true });
	for (const s of ["a", "b"]) writeFileSync(join(dir, "scratchpad", `${s}.md`), scratchEntry("npm err! etimedout"), "utf-8");

	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `advisory section must not fail doctor: ${r.stdout}\n${r.stderr}`);
	assert.ok(r.stdout.includes("== lesson candidates =="), `expected lesson section: ${r.stdout}`);
	assert.ok(r.stdout.includes("resolution-pair"), `expected resolution-pair: ${r.stdout}`);

	const j = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf-8" });
	assert.equal(j.status, 0);
	const parsed = JSON.parse(j.stdout) as { lessons: { kind: string; signature: string; sessions: number }[] };
	assert.equal(parsed.lessons.length, 1);
	assert.equal(parsed.lessons[0].signature, "npm err! etimedout");
	assert.equal(parsed.lessons[0].sessions, 2);
});

/** Every file and directory under dir → contents (dirs as ""): detects moves, deletes and edits. */
function snapshotTree(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			if (statSync(p).isDirectory()) {
				out.set(`${p}/`, "");
				walk(p);
			} else {
				out.set(p, readFileSync(p, "utf-8"));
			}
		}
	};
	walk(dir);
	return out;
}

/** Paths that were added, removed, or changed between two snapshots. */
function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
	const keys = new Set([...before.keys(), ...after.keys()]);
	return [...keys].filter((k) => before.get(k) !== after.get(k)).map((k) => (before.has(k) ? (after.has(k) ? `~ ${k}` : `- ${k}`) : `+ ${k}`));
}

test("doctor is read-only: no legacy-home migration and no scratchpad rotation (text and --json)", () => {
	const { home, root, env } = t();
	assert.equal(initAll(env).status, 0, "init failed");
	const project = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-doctor-proj-")));
	seedMemory(root, project);
	// An old scratchpad entry: TTL rotation would delete it.
	const scratch = join(root, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "scratchpad");
	mkdirSync(scratch, { recursive: true });
	const old = join(scratch, "old.md");
	writeFileSync(old, "---\nsession: old\n---\n\n## 2026-01-01T00:00:00Z · bash · code/test\n- sig: x\n- count: 1\n- last: 2026-01-01T00:00:00Z\n- cwd: /x · branch: main\n- tail:\n  ```\n  x\n  ```\n", "utf-8");
	const past = new Date(Date.now() - 30 * 86_400_000);
	utimesSync(old, past, past);
	// A legacy home that migrate would move into the shared root.
	const legacy = join(home, ".claude", "projects", "-legacy", "memory");
	mkdirSync(legacy, { recursive: true });
	writeFileSync(join(legacy, "MEMORY.md"), "# legacy\n", "utf-8");

	const before = snapshotTree(home);
	for (const args of [[], ["--json"]]) {
		const r = spawnSync(process.execPath, [CLI, "doctor", ...args], { env, cwd: project, encoding: "utf-8" });
		assert.equal(r.status, 0, `doctor ${args.join(" ")} failed: ${r.stdout}\n${r.stderr}`);
		assert.deepEqual(changedPaths(before, snapshotTree(home)), [], `doctor ${args.join(" ")} changed the disk`);
	}
	assert.equal(existsSync(old), true, "rotation deleted an old scratchpad entry");
	assert.equal(existsSync(legacy), true, "migration moved a legacy home");
});

test("doctor reports a pending legacy migration and points at `agent-memory migrate`", () => {
	const { home, env } = t();
	const legacy = join(home, ".claude", "projects", "-legacy", "memory");
	mkdirSync(legacy, { recursive: true });
	writeFileSync(join(legacy, "MEMORY.md"), "# legacy\n", "utf-8");
	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.ok(r.stdout.includes("would move") && r.stdout.includes("agent-memory migrate"), `no migrate hint: ${r.stdout}`);
});

test("doctor warns (warn: true, exit 0) when both canonical and raw split memory dirs exist across worktree/subdir", () => {
	const { root, env } = t();
	assert.equal(initAll(env).status, 0, "init failed");

	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-doctor-split-")));
	const repo = join(base, "repo");
	mkdirSync(repo, { recursive: true });
	assert.equal(spawnSync("git", ["init"], { cwd: repo, encoding: "utf-8" }).status, 0);
	assert.equal(
		spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"], { cwd: repo, encoding: "utf-8" }).status,
		0,
	);
	const wt = join(base, "wt");
	assert.equal(spawnSync("git", ["worktree", "add", wt, "-b", "wt-doc"], { cwd: repo, encoding: "utf-8" }).status, 0);
	const subdir = join(repo, "sub");
	mkdirSync(subdir, { recursive: true });

	// Seed only canonical first -> no split-memory-alias warning.
	seedMemory(root, repo);
	const canonicalDir = join(root, "projects", slug(repo), "memory");
	const clean = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, cwd: wt, encoding: "utf-8" });
	assert.equal(clean.status, 0, clean.stderr);
	const cleanJson = JSON.parse(clean.stdout) as { checks: { harness: string; checks: { name: string; warn?: boolean }[] }[] };
	assert.equal(cleanJson.checks.some((g) => g.checks.some((c) => c.name === "split-memory-alias")), false);

	// Now create raw split memory dirs for worktree and subdir -> warn: true, exit 0.
	// (Note: OS chdir resolves symlinks before process.cwd(), so symlink aliases are tested via findSplitMemoryAlias.)
	for (const aliasCwd of [wt, subdir]) {
		const rawDir = join(root, "projects", slug(aliasCwd), "memory");
		mkdirSync(rawDir, { recursive: true });

		const txt = spawnSync(process.execPath, [CLI, "doctor"], { env, cwd: aliasCwd, encoding: "utf-8" });
		assert.equal(txt.status, 0, `split-memory-alias should not fail exit code: ${txt.stdout}\n${txt.stderr}`);
		assert.ok(txt.stdout.includes("⚠ split-memory-alias"), `missing warning in text output for ${aliasCwd}:\n${txt.stdout}`);
		assert.ok(txt.stdout.includes(canonicalDir) && txt.stdout.includes(rawDir), `missing paths in warning:\n${txt.stdout}`);

		const j = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, cwd: aliasCwd, encoding: "utf-8" });
		assert.equal(j.status, 0, j.stderr);
		const parsed = JSON.parse(j.stdout) as {
			checks: { harness: string; checks: { name: string; ok: boolean; warn?: boolean; detail?: string }[] }[];
		};
		const c = parsed.checks.flatMap((g) => g.checks).find((x) => x.name === "split-memory-alias");
		assert.ok(c, `missing split-memory-alias check in json for ${aliasCwd}`);
		assert.equal(c.ok, true);
		assert.equal(c.warn, true);
		assert.ok(c.detail?.includes(canonicalDir) && c.detail?.includes(rawDir));
	}
});

function seedGlobalMemory(root: string, modified = new Date().toISOString().slice(0, 10)): string {
	const dir = join(root, "global", "memory");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "MEMORY.md"), `# Global Memory\n\n- [prefs.md](prefs.md)\n`, "utf-8");
	writeFileSync(join(dir, "prefs.md"), `---\nmetadata:\n  modified: ${modified}\n  tags:\n    - type/user\n---\n\nprefs\n`, "utf-8");
	return dir;
}

test("doctor: without global/memory emits no globalAudit key or global noise", () => {
	const { root, env } = t();
	assert.equal(initAll(env).status, 0);
	seedMemory(root, process.cwd());
	const j = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf-8" });
	assert.equal(j.status, 0);
	const parsed = JSON.parse(j.stdout) as Record<string, unknown>;
	assert.equal("globalAudit" in parsed, false);
});

test("doctor: audits global/memory when present and factors problems into health status", () => {
	const { root, env } = t();
	assert.equal(initAll(env).status, 0);
	seedMemory(root, process.cwd());
	const gDir = seedGlobalMemory(root);

	// Healthy global memory: printed alongside project memory, exits 0, included in --json and status
	const ok = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.equal(ok.status, 0, ok.stdout);
	assert.ok(ok.stdout.includes(gDir), `expected global memory dir in doctor output: ${ok.stdout}`);
	assert.ok(ok.stdout.includes("✓ all healthy"));

	const okJson = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf-8" });
	assert.equal(okJson.status, 0);
	const parsed = JSON.parse(okJson.stdout) as { globalAudit?: { dir: string; fileCount: number } };
	assert.equal(parsed.globalAudit?.dir, gDir);
	assert.equal(parsed.globalAudit?.fileCount, 2);

	const statusOk = spawnSync(process.execPath, [CLI, "status"], { env, encoding: "utf-8" });
	assert.equal(statusOk.status, 0);
	assert.ok(statusOk.stdout.includes("mem 3✓ 0⚠"), `expected 2 project + 1 global healthy files: ${statusOk.stdout}`);

	// Stale/unindexed file in global memory causes doctor to fail (exit 1)
	writeFileSync(join(gDir, "orphan.md"), "---\nmetadata:\n  modified: 2020-01-01\n---\n\norphan\n", "utf-8");
	const bad = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	assert.equal(bad.status, 1, `expected exit 1 on global memory problems: ${bad.stdout}`);
	assert.ok(bad.stdout.includes("✗ problems found"));
	assert.ok(bad.stdout.includes("orphan.md"));
});

test("doctor: unreadable global/memory is a PROBLEM (exit 1)", { skip: process.platform === "win32" }, () => {
	const { root, env } = t();
	assert.equal(initAll(env).status, 0);
	seedMemory(root, process.cwd());
	const gDir = seedGlobalMemory(root);
	chmodSync(gDir, 0o000);
	const r = spawnSync(process.execPath, [CLI, "doctor"], { env, encoding: "utf-8" });
	chmodSync(gDir, 0o755);
	assert.equal(r.status, 1, `expected exit 1 for unreadable global memory: ${r.stdout}`);
	assert.ok(r.stdout.includes(`cannot read ${gDir}`));
});
