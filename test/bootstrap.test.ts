import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditDir, parseModified, parseType } from "../src/core/audit.ts";
import { bootstrapMemoryHome } from "../src/core/bootstrap.ts";

test("bootstrapMemoryHome creates MEMORY.md and NOW.md that pass auditDir with 0 issues", () => {
	const root = mkdtempSync(join(tmpdir(), "am-boot-"));
	const memDir = join(root, "projects", "-repo", "memory");
	const now = new Date();
	const today = now.toISOString().slice(0, 10);

	const res = bootstrapMemoryHome(memDir, now);
	assert.equal(res.dir, memDir);
	assert.deepEqual(res.created, ["MEMORY.md", "NOW.md"]);
	assert.deepEqual(res.skipped, []);
	assert.equal(existsSync(join(memDir, "MEMORY.md")), true);
	assert.equal(existsSync(join(memDir, "NOW.md")), true);

	const nowContent = readFileSync(join(memDir, "NOW.md"), "utf-8");
	assert.equal(parseType(nowContent), "project");
	assert.equal(parseModified(nowContent), today);
	assert.match(nowContent, /^name: NOW$/m);
	assert.match(nowContent, /^\s*node_type: memory$/m);

	const audit = auditDir(memDir);
	assert.ok(audit !== null);
	assert.equal(audit.fileCount, 2);
	assert.deepEqual(audit.report.indexProblems, []);
	for (const f of audit.report.report) {
		assert.deepEqual(f.issues, [], `unexpected issues for ${f.name}: ${f.issues.join(", ")}`);
	}
});

test("bootstrapMemoryHome is idempotent and never overwrites existing MEMORY.md or NOW.md", () => {
	const root = mkdtempSync(join(tmpdir(), "am-boot-idem-"));
	const memDir = join(root, "memory");

	const first = bootstrapMemoryHome(memDir);
	assert.deepEqual(first.created, ["MEMORY.md", "NOW.md"]);
	assert.deepEqual(first.skipped, []);

	const customIndex = "# Custom Index\n\nKeep me intact.\n";
	const customNow = "---\nname: NOW\ndescription: custom\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: 2026-10-01\n---\n\nCustom NOW body.\n";
	writeFileSync(join(memDir, "MEMORY.md"), customIndex, "utf-8");
	writeFileSync(join(memDir, "NOW.md"), customNow, "utf-8");

	const second = bootstrapMemoryHome(memDir);
	assert.deepEqual(second.created, []);
	assert.deepEqual(second.skipped, ["MEMORY.md", "NOW.md"]);
	assert.equal(readFileSync(join(memDir, "MEMORY.md"), "utf-8"), customIndex);
	assert.equal(readFileSync(join(memDir, "NOW.md"), "utf-8"), customNow);
});

test("bootstrapMemoryHome creates only missing files when one already exists", () => {
	const root = mkdtempSync(join(tmpdir(), "am-boot-partial-"));
	const memDir = join(root, "memory");
	mkdirSync(memDir, { recursive: true });
	const customIndex = "# Existing Index\n";
	writeFileSync(join(memDir, "MEMORY.md"), customIndex, "utf-8");

	const res = bootstrapMemoryHome(memDir);
	assert.deepEqual(res.created, ["NOW.md"]);
	assert.deepEqual(res.skipped, ["MEMORY.md"]);
	assert.equal(readFileSync(join(memDir, "MEMORY.md"), "utf-8"), customIndex);
	assert.equal(existsSync(join(memDir, "NOW.md")), true);
});
