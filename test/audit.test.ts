import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ageDays, auditDir, auditMemory, parseModified, parseType, renderReport, staleThreshold } from "../src/core/audit.ts";

const FM = (modified: string, type = "project") =>
	`---\nname: x\ndescription: "d"\ntags:\n  - type/${type}\nmetadata:\n  type: ${type}\n  modified: ${modified}\n---\n\n# Body\n`;

test("parseModified reads the frontmatter modified date, null when absent", () => {
	assert.equal(parseModified(FM("2026-09-14")), "2026-09-14");
	assert.equal(parseModified("---\nname: x\n---\nbody"), null);
	assert.equal(parseModified("no frontmatter at all"), null);
	assert.equal(parseModified(FM("not-a-date")), null);
});

test("ageDays computes today-minus-modified; future dates are negative", () => {
	assert.equal(ageDays("2026-09-12", "2026-09-14"), 2);
	assert.equal(ageDays("2026-09-14", "2026-09-14"), 0);
	assert.ok(ageDays("2026-09-20", "2026-09-14") < 0);
	assert.equal(ageDays("garbage", "2026-09-14"), null);
});

test("staleThreshold: NOW.md 7 days, project topics 14, reference 30", () => {
	assert.equal(staleThreshold("NOW.md", null), 7);
	assert.equal(staleThreshold("pi-subagent-setup.md", "project"), 14);
	assert.equal(staleThreshold("gws-cli.md", "reference"), 30);
	assert.equal(staleThreshold("x.md", null), 30);
});

test("auditMemory: healthy recent indexed file has no issues", () => {
	const files = { "topic.md": FM("2026-09-10") };
	const idx = "- [topic](topic.md) — thing. Read when: doing things.";
	const a = auditMemory(files, idx, "2026-09-14");
	const f = a.report[0];
	assert.equal(f.stale, false);
	assert.deepEqual(f.issues, []);
	assert.deepEqual(a.indexProblems, []);
});

test("auditMemory flags stale project files beyond threshold with age", () => {
	const files = { "topic.md": FM("2026-08-20") };
	const idx = "- [topic](topic.md) — thing. Read when: doing things.";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.ok(a.report[0].stale);
	assert.equal(a.report[0].age, 25);
});

test("auditMemory flags future-dated and missing-modified frontmatter", () => {
	const files = {
		"future.md": FM("2027-01-01"),
		"nodate.md": "---\nname: x\n---\nbody",
	};
	const idx = "- [future](future.md) — a. Read when: x.\n- [nodate](nodate.md) — b. Read when: y.";
	const a = auditMemory(files, idx, "2026-09-14");
	const future = a.report.find((f) => f.name === "future.md");
	const nodate = a.report.find((f) => f.name === "nodate.md");
	assert.ok(future!.issues.some((i) => /future/i.test(i)));
	assert.ok(nodate!.issues.some((i) => /modified/i.test(i)));
});

test("auditMemory cross-checks index and files both ways", () => {
	const files = {
		"present.md": FM("2026-09-14"),
		"orphan.md": FM("2026-09-14"),
	};
	const idx = "- [present](present.md) — ok. Read when: x.\n- [ghost](ghost.md) — missing. Read when: y.";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.ok(a.indexProblems.some((p) => /ghost\.md/.test(p) && /indexed but missing/i.test(p)));
	assert.ok(a.indexProblems.some((p) => /orphan\.md/.test(p) && /not in index/i.test(p)));
});

test("auditMemory does not mistake a parenthesized prose mention of *.md for an index pointer", () => {
	// Prose like "(the notes live in notes.md)" is NOT a MEMORY.md pointer —
	// the old bare-paren regex flagged notes.md as "indexed but missing".
	const files = { "topic.md": FM("2026-09-14") };
	const idx = "- [topic](topic.md) — ok. Read when: x.\n\nThe topic file is good (the raw dump also lives in dump-notes.md on some other disk).";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.deepEqual(a.indexProblems, []);
	assert.deepEqual(a.report[0].issues, []);
});

test("auditMemory exempts MEMORY.md and NOW.md from index requirements", () => {
	const files = { "MEMORY.md": "# index", "NOW.md": "---\nname: NOW\n---\ndigest" };
	const a = auditMemory(files, "", "2026-09-14");
	assert.deepEqual(a.indexProblems, []);
});

test("renderReport: healthy directory shows counts and all-healthy line", () => {
	const files = { "topic.md": FM("2026-09-14") };
	const idx = "- [topic](topic.md) — thing. Read when: doing things.";
	const a = auditMemory(files, idx, "2026-09-14");
	const out = renderReport("/mem", a, 2);
	assert.match(out, /\/mem/);
	assert.match(out, /2 files · 2 healthy · 0 stale · 0 index problems/);
	assert.match(out, /✓ all healthy/);
});

test("renderReport: problem files get ⚠️/⏳ lines with reasons and dates", () => {
	const files = {
		"old.md": FM("2026-07-01"),
		"future.md": FM("2027-01-01", "reference"),
	};
	const idx = "- [old](old.md) — a. Read when: x.\n- [future](future.md) — b. Read when: y.";
	const a = auditMemory(files, idx, "2026-09-14");
	const out = renderReport("/mem", a, 2);
	assert.match(out, /⏳ old\.md — stale: not updated for \d+ days \(threshold 14\) \(modified: 2026-07-01\)/);
	assert.match(out, /⚠️ future\.md — modified date is in the future/);
	assert.doesNotMatch(out, /all healthy/);
});

test("renderReport: index problems are listed separately", () => {
	const files = { "orphan.md": FM("2026-09-14") };
	const a = auditMemory(files, "", "2026-09-14");
	const out = renderReport("/mem", a, 1);
	assert.match(out, /index: orphan\.md: present on disk but not in index/);
});

test("auditMemory accepts a topic with source: frontmatter (no issue)", () => {
	const body = "---\nname: lesson\ndescription: d\ntags:\n  - type/project\nmetadata:\n  type: project\n  modified: 2026-09-14\nsource: handoffs/2026-10-08-1000-ab12cd34.md\n---\n\n# Body\n";
	const a = auditMemory({ "lesson.md": body }, "- [lesson](lesson.md) — thing. Read when: doing things.", "2026-09-14");
	assert.deepEqual(a.report[0].issues, []);
});

test("parseType extracts type tag from frontmatter and returns null otherwise", () => {
	assert.equal(parseType(FM("2026-09-14", "project")), "project");
	assert.equal(parseType(FM("2026-09-14", "reference")), "reference");
	assert.equal(parseType(FM("2026-09-14", "feedback")), "feedback");
	assert.equal(parseType(FM("2026-09-14", "user")), "user");
	assert.equal(parseType("---\nname: x\n---\nbody"), null);
	assert.equal(parseType("no frontmatter"), null);
});

test("auditDir reads top-level .md files, skips backup-*, and returns null when dir is unreadable", () => {
	assert.equal(auditDir(join(tmpdir(), "am-missing-audit-dir")), null);
	const dir = mkdtempSync(join(tmpdir(), "am-audit-dir-"));
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(dir, "MEMORY.md"), "- [a](a.md) — ok\n", "utf-8");
	writeFileSync(join(dir, "a.md"), FM(today, "reference"), "utf-8");
	writeFileSync(join(dir, "backup-2026.md"), "unindexed backup", "utf-8");
	mkdirSync(join(dir, "scratchpad"), { recursive: true });
	writeFileSync(join(dir, "scratchpad", "s1.md"), "ignored", "utf-8");
	const res = auditDir(dir)!;
	assert.equal(res.fileCount, 2);
	assert.deepEqual(res.report.indexProblems, []);
	assert.deepEqual(res.report.report[0].issues, []);
});
