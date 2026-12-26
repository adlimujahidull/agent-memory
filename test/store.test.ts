import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { auditDir } from "../src/core/audit.ts";
import {
	appendMemoryFile,
	assertSafeFilename,
	listMemoryFiles,
	readMemoryContext,
	readMemoryFile,
	stampFrontmatterModified,
	writeMemoryFile,
} from "../src/core/store.ts";

test("assertSafeFilename rejects traversal, paths, empty, and non-md files", () => {
	assert.equal(assertSafeFilename("topic.md"), "topic.md");
	assert.equal(assertSafeFilename("NOW.md"), "NOW.md");
	assert.throws(() => assertSafeFilename(""), /Invalid filename/);
	assert.throws(() => assertSafeFilename(" "), /Invalid filename/);
	assert.throws(() => assertSafeFilename("../secret.md"), /no paths allowed/);
	assert.throws(() => assertSafeFilename("sub/topic.md"), /no paths allowed/);
	assert.throws(() => assertSafeFilename("sub\\topic.md"), /no paths allowed/);
	assert.throws(() => assertSafeFilename("notes.txt"), /must end with \.md/);
	assert.throws(() => assertSafeFilename(".md"), /must end with \.md/);
});

test("stampFrontmatterModified updates existing modified date or inserts under metadata", () => {
	const existing = "---\nname: foo\nmetadata:\n  type: project\n  modified: 2025-01-01\n---\nBody\n";
	const stamped = stampFrontmatterModified(existing, "2026-12-12");
	assert.equal(stamped.modifiedDate, "2026-12-12");
	assert.match(stamped.content, /modified: 2026-12-12/);
	assert.doesNotMatch(stamped.content, /2025-01-01/);

	const noMod = "---\nname: foo\nmetadata:\n  type: project\n---\nBody\n";
	const inserted = stampFrontmatterModified(noMod, "2026-12-12");
	assert.equal(inserted.modifiedDate, "2026-12-12");
	assert.match(inserted.content, /metadata:\n  modified: 2026-12-12/);

	const plain = "# No frontmatter\nJust text.\n";
	const untouched = stampFrontmatterModified(plain, "2026-12-12");
	assert.equal(untouched.modifiedDate, null);
	assert.equal(untouched.content, plain);
});

test("writeMemoryFile auto-bootstraps missing project home, stamps modified, upserts index, and passes auditDir", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-store-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-proj-"));
	const today = new Date().toISOString().slice(0, 10);

	const res = writeMemoryFile(project, {
		file: "build-notes.md",
		content: "---\nname: build-notes\ndescription: \"Build setup\"\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: 2020-01-01\n---\n\n# Build Notes\nUse npm run build.\n",
		indexLine: "- [Build Notes](build-notes.md) — build commands. Read when: building.",
	});

	assert.equal(res.bootstrapped, true);
	assert.equal(res.indexUpdated, true);
	assert.equal(res.modifiedDate, today);
	assert.deepEqual(res.warnings, []);
	assert.ok(existsSync(join(res.dir, "NOW.md")));
	assert.ok(existsSync(join(res.dir, "MEMORY.md")));

	// Re-writing updates index line in place without duplicating
	const res2 = writeMemoryFile(project, {
		file: "build-notes.md",
		content: "---\nname: build-notes\ndescription: \"Build setup v2\"\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: 2020-01-01\n---\n\n# Build Notes\nUse npm run build && npm test.\n",
		indexLine: "- [Build Notes](build-notes.md) — build & test commands. Read when: building or testing.",
	});
	assert.equal(res2.bootstrapped, false);
	assert.equal(res2.indexUpdated, true);

	const indexText = readFileSync(join(res.dir, "MEMORY.md"), "utf-8");
	const matches = indexText.match(/\]\(build-notes\.md\)/g) ?? [];
	assert.equal(matches.length, 1);
	assert.match(indexText, /build & test commands/);

	const audit = auditDir(res.dir);
	assert.ok(audit);
	assert.equal(audit.report.indexProblems.length, 0);
	assert.equal(audit.report.report.filter((f) => f.issues.length > 0).length, 0);
});

test("readMemoryContext returns project + global + handoff kickoff pointer", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-ctx-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-ctx-proj-"));

	// Empty initially
	const empty = readMemoryContext(project);
	assert.equal(empty.projectDir, null);
	assert.equal(empty.globalDir, null);
	assert.match(empty.rendered, /No persistent memory home/);

	// Write project + global files
	writeMemoryFile(project, {
		file: "NOW.md",
		content: "---\nname: NOW\nmetadata:\n  modified: 2026-01-01\n---\n# Now\nActive task.\n",
	});
	writeMemoryFile(project, {
		file: "style.md",
		scope: "global",
		content: "---\nname: style\nmetadata:\n  modified: 2026-01-01\n---\n# Style\nConcise.\n",
		indexLine: "- [Style](style.md) — user style.",
	});

	// Add a fresh handoff with unresolved failure
	const ctx0 = readMemoryContext(project);
	assert.ok(ctx0.projectDir);
	const handoffs = join(ctx0.projectDir, "handoffs");
	mkdirSync(handoffs, { recursive: true });
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
	writeFileSync(
		join(handoffs, `${stamp}-abc12345.md`),
		"---\nunresolved: 1\ntop_signature: \"ERR_FAIL\"\n---\n# Handoff\n",
		"utf-8",
	);

	const full = readMemoryContext(project, { now });
	assert.ok(full.now?.includes("Active task."));
	assert.ok(full.globalIndex?.includes("style.md"));
	assert.ok(full.kickoff?.includes("ERR_FAIL"));
	assert.match(full.rendered, /NOW\.md/);
	assert.match(full.rendered, /Global MEMORY\.md/);
	assert.match(full.rendered, /Last-session handoff/);
});

test("listMemoryFiles, readMemoryFile, and appendMemoryFile work across scopes", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_HOME; });
	const root = mkdtempSync(join(tmpdir(), "am-rw-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-rw-proj-"));

	assert.equal(listMemoryFiles(project), null);
	assert.equal(readMemoryFile(project, "notes.md"), null);

	writeMemoryFile(project, { file: "notes.md", content: "line1" });
	appendMemoryFile(project, { file: "notes.md", content: "\nline2" });

	const read = readMemoryFile(project, "notes.md");
	assert.equal(read?.content, "line1\nline2");

	const listed = listMemoryFiles(project);
	assert.ok(listed);
	assert.deepEqual(listed.files, ["MEMORY.md", "NOW.md", "notes.md"]);
});

test("readMemoryContext enforces strict budget in priority order and ranks MEMORY.md topics", (t) => {
	t.after(() => {
		delete process.env.AGENT_MEMORY_HOME;
		delete process.env.AGENT_MEMORY_MAX_CHARS;
	});
	const root = mkdtempSync(join(tmpdir(), "am-budget-"));
	process.env.AGENT_MEMORY_HOME = root;
	const project = mkdtempSync(join(tmpdir(), "am-budget-proj-"));

	writeMemoryFile(project, {
		file: "NOW.md",
		content: "---\nname: NOW\nmetadata:\n  modified: 2026-12-26\n---\n# Now\nCritical active task.\n",
		touchModified: false,
	});
	writeMemoryFile(project, {
		file: "old-topic.md",
		content: "---\nname: old-topic\nmetadata:\n  modified: 2026-01-01\n---\nOld.\n",
		indexLine: "- [Old Topic](old-topic.md) — very old topic entry with extra descriptive text to fill space.",
		touchModified: false,
	});
	writeMemoryFile(project, {
		file: "recent-topic.md",
		content: "---\nname: recent-topic\nmetadata:\n  modified: 2026-12-25\n---\nRecent.\n",
		indexLine: "- [Recent Topic](recent-topic.md) — recently modified topic entry.",
		touchModified: false,
	});
	writeMemoryFile(project, {
		file: "pinned-topic.md",
		content: "---\nname: pinned-topic\nmetadata:\n  modified: 2026-06-01\n---\nPinned.\n",
		indexLine: "- [Pinned Topic](pinned-topic.md) — keep this file current while rollout is live.",
		touchModified: false,
	});
	writeMemoryFile(project, {
		file: "prefs.md",
		scope: "global",
		content: "---\nname: prefs\nmetadata:\n  modified: 2026-12-20\n---\nBe concise.\n",
		indexLine: "- [Prefs](prefs.md) — global user prefs.",
		touchModified: false,
	});

	// Default budget: nothing truncated
	const full = readMemoryContext(project);
	assert.equal(full.truncated, false);
	assert.equal(full.omittedTopics, 0);

	// Tight budget: keeps NOW.md + global prefs, trims MEMORY.md keeping pinned + recent over old
	const tightBudget = full.rendered.length - 10;
	const tight = readMemoryContext(project, { maxChars: tightBudget });
	assert.equal(tight.truncated, true);
	assert.ok(tight.usedChars <= tightBudget, `expected usedChars (${tight.usedChars}) <= ${tightBudget}`);
	assert.ok(tight.omittedTopics >= 1);
	assert.match(tight.rendered, /Critical active task\./);
	assert.match(tight.rendered, /Prefs/);
	assert.match(tight.rendered, /Pinned Topic/);
	assert.doesNotMatch(tight.rendered, /Old Topic/);
	assert.match(tight.rendered, /omitted to fit budget/);

	// AGENT_MEMORY_MAX_CHARS env var override works
	process.env.AGENT_MEMORY_MAX_CHARS = String(tightBudget);
	const fromEnv = readMemoryContext(project);
	assert.equal(fromEnv.budgetChars, tightBudget);
	assert.equal(fromEnv.truncated, true);
});
