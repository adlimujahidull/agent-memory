import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrateLegacyHomes, migrationProblems, planLegacyMigrations } from "../src/core/migrate.ts";

function fakeHome(): string {
	const root = mkdtempSync(join(tmpdir(), "hm-mig-"));
	mkdirSync(join(root, ".claude", "projects", "-p1", "memory"), { recursive: true });
	writeFileSync(join(root, ".claude", "projects", "-p1", "memory", "MEMORY.md"), "# i\n");
	return root;
}

test("moves legacy home to neutral home and records it", () => {
	const root = fakeHome();
	const prevHome = process.env.HOME, prevRoot = process.env.AGENT_MEMORY_HOME;
	process.env.HOME = root; process.env.AGENT_MEMORY_HOME = join(root, ".agent-memory");
	const r = migrateLegacyHomes();
	assert.equal(r.moved.length, 1);
	assert.equal(existsSync(join(root, ".agent-memory", "projects", "-p1", "memory", "MEMORY.md")), true);
	assert.equal(existsSync(join(root, ".claude", "projects", "-p1", "memory")), false);
	assert.equal(loadMigrations(root).length, 1);
	if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
	if (prevRoot === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prevRoot;
});
function loadMigrations(root: string) {
	return JSON.parse(readFileSync(join(root, ".agent-memory", "install-manifest.json"), "utf-8")).migrations;
}
function withEnv(root: string, fn: () => void) {
	const prevHome = process.env.HOME, prevRoot = process.env.AGENT_MEMORY_HOME;
	process.env.HOME = root; process.env.AGENT_MEMORY_HOME = join(root, ".agent-memory");
	try { fn(); } finally {
		if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
		if (prevRoot === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prevRoot;
	}
}

test("skips when target already exists", () => {
	const root = fakeHome();
	mkdirSync(join(root, ".agent-memory", "projects", "-p1", "memory"), { recursive: true });
	const prevHome = process.env.HOME, prevRoot = process.env.AGENT_MEMORY_HOME;
	process.env.HOME = root; process.env.AGENT_MEMORY_HOME = join(root, ".agent-memory");
	const r = migrateLegacyHomes();
	assert.equal(r.moved.length, 0);
	assert.equal(r.errors.length, 1);
	assert.equal(existsSync(join(root, ".claude", "projects", "-p1", "memory", "MEMORY.md")), true);
	if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
	if (prevRoot === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prevRoot;
});

test("a failing rename is recorded as an error and prior moves are kept", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-mig-fail-"));
	mkdirSync(join(root, ".claude", "projects", "-p1", "memory"), { recursive: true });
	writeFileSync(join(root, ".claude", "projects", "-p1", "memory", "MEMORY.md"), "# p1\n");
	mkdirSync(join(root, ".claude", "projects", "-p2", "memory"), { recursive: true });
	writeFileSync(join(root, ".claude", "projects", "-p2", "memory", "MEMORY.md"), "# p2\n");
	// Make the target parent for -p1 unwritable so the rename fails (EACCES on macOS).
	const p1TargetParent = join(root, ".agent-memory", "projects", "-p1");
	mkdirSync(p1TargetParent, { recursive: true });
	chmodSync(p1TargetParent, 0o555);
	withEnv(root, () => {
		const r = migrateLegacyHomes(); // must not throw
		assert.equal(r.moved.length, 1); // -p2 still moved
		assert.match(r.moved[0].from, /-p2\/memory$/);
		assert.equal(r.errors.length, 1);
		assert.ok(r.errors[0].startsWith("failed to move "));
		assert.ok(r.errors[0].includes("-p1/memory"));
		// prior (successful) move is persisted in the manifest
		const migrations = loadMigrations(root);
		assert.equal(migrations.length, 1);
		assert.match(migrations[0].from, /-p2\/memory$/);
		assert.equal(existsSync(join(root, ".claude", "projects", "-p1", "memory", "MEMORY.md")), true);
	});
	chmodSync(p1TargetParent, 0o755); // allow cleanup
});

test("a corrupt manifest is reported and not clobbered", () => {
	const root = fakeHome();
	const manifestFile = join(root, ".agent-memory", "install-manifest.json");
	mkdirSync(dirname(manifestFile), { recursive: true });
	writeFileSync(manifestFile, "{ not valid json", "utf-8");
	withEnv(root, () => {
		const r = migrateLegacyHomes();
		assert.equal(r.moved.length, 1); // the move itself still happens
		assert.equal(r.errors.filter((e) => e.includes("is corrupt — not recording migrations")).length, 1);
		assert.equal(readFileSync(manifestFile, "utf-8"), "{ not valid json"); // untouched
	});
});

test("planLegacyMigrations and migrationProblems report moves and conflicts read-only", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-mig-plan-"));
	mkdirSync(join(root, ".claude", "projects", "-move-me", "memory"), { recursive: true });
	mkdirSync(join(root, ".claude", "projects", "-conflict", "memory"), { recursive: true });
	mkdirSync(join(root, ".agent-memory", "projects", "-conflict", "memory"), { recursive: true });
	withEnv(root, () => {
		const plan = planLegacyMigrations();
		assert.equal(plan.moves.length, 1);
		assert.match(plan.moves[0].from, /-move-me\/memory$/);
		assert.equal(plan.conflicts.length, 1);
		assert.match(plan.conflicts[0].from, /-conflict\/memory$/);
		const probs = migrationProblems(plan);
		assert.equal(probs.length, 1);
		assert.match(probs[0], /both homes exist:/);
		// Read-only: source still exists
		assert.equal(existsSync(join(root, ".claude", "projects", "-move-me", "memory")), true);
	});
});
