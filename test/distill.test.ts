import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditDir, parseModified, parseType } from "../src/core/audit.ts";
import { bootstrapMemoryHome } from "../src/core/bootstrap.ts";
import { buildDistillPlan, collectLessonCandidates, consolidateLessons, findLessonCandidates, LESSONS_FILE } from "../src/core/distill.ts";
import { writeHandoff } from "../src/core/handoff.ts";
import { findRecall, isSignatureCovered } from "../src/core/recall.ts";
import { appendFailure, markResolved } from "../src/core/scratchpad.ts";

const entry = (signature: string) => ({ ts: "t", tool: "bash", class: "unknown" as const,
	signature, count: 1, lastSeen: "t", cwd: "/x", branch: "main", tail: "" });

test("resolution-pair: ≥2 sessions, absent from latest unresolved", () => {
	const out = findLessonCandidates({
		sessions: [
			{ sessionId: "a", file: "a.md", entries: [entry("npm err! etimedout")] },
			{ sessionId: "b", file: "b.md", entries: [entry("npm err! etimedout")] },
		],
		latestUnresolved: [],
		topicContents: [],
	});
	assert.deepEqual(out.map((c) => c.kind), ["resolution-pair"]);
});

test("repeating-uncovered: ≥3 sessions and no topic coverage", () => {
	const sessions = ["a", "b", "c"].map((s) => ({ sessionId: s, file: `${s}.md`, entries: [entry("sig x")] }));
	const out = findLessonCandidates({ sessions, latestUnresolved: ["sig x"], topicContents: [] });
	assert.equal(out[0].kind, "repeating-uncovered");
});

test("topic coverage suppresses the nag; limit caps at 3; one entry per signature", () => {
	const sig = "error: daemon socket timeout";
	const sessions = ["a", "b", "c"].map((s) => ({ sessionId: s, file: `${s}.md`, entries: [entry(sig)] }));
	const covered = findLessonCandidates({ sessions, latestUnresolved: [], topicContents: [`fix notes: ${sig} — restart the daemon`] });
	assert.equal(covered.length, 0);
	// 4 distinct signatures across ≥2 sessions each → at most 3 candidates
	const four = [1, 2, 3, 4].map((i) => ["a", "b"].map((s) => ({ sessionId: s + i, file: `${s}${i}.md`, entries: [entry(`sig ${i}`)] }))).flat();
	const limited = findLessonCandidates({ sessions: four, latestUnresolved: [], topicContents: [] });
	assert.equal(limited.length, 3);
});

test("distill coverage stays consistent with recall (token-overlap suppresses, degenerate short sigs do not)", () => {
	const sig = "error: emfile: too many open files at #";
	const paraphrasedTopic = "# Tools\n\nWhen EMFILE happens because too many open files exist, raise ulimit -n.\n";
	const dir = mkdtempSync(join(tmpdir(), "am-distill-cons-"));
	writeFileSync(join(dir, "tools.md"), paraphrasedTopic, "utf-8");

	// Paraphrased note triggers both recall and distill suppression
	assert.equal(findRecall(dir, sig).length > 0, true);
	assert.equal(isSignatureCovered(sig, [paraphrasedTopic]), true);
	const suppressed = findLessonCandidates({
		sessions: ["a", "b"].map((s) => ({ sessionId: s, file: `${s}.md`, entries: [entry(sig)] })),
		latestUnresolved: [],
		topicContents: [paraphrasedTopic],
	});
	assert.equal(suppressed.length, 0);

	// Degenerate short signature ("failed") triggers neither recall nor distill suppression
	const proseTopic = "The previous build failed during compilation.";
	writeFileSync(join(dir, "build.md"), proseTopic, "utf-8");
	assert.equal(findRecall(dir, "failed").length, 0);
	assert.equal(isSignatureCovered("failed", [proseTopic]), false);
	const notSuppressed = findLessonCandidates({
		sessions: ["a", "b"].map((s) => ({ sessionId: s, file: `${s}.md`, entries: [entry("failed")] })),
		latestUnresolved: [],
		topicContents: [proseTopic],
	});
	assert.equal(notSuppressed.length, 1);
});

test("buildDistillPlan generates valid kebab-case stubs, frontmatter, and index lines that pass auditDir", () => {
	const root = mkdtempSync(join(tmpdir(), "am-distill-"));
	const memDir = join(root, "memory");
	const now = new Date();
	const today = now.toISOString().slice(0, 10);
	bootstrapMemoryHome(memDir, now);

	// Seed 2 sessions with the same resolved failure (not in latest handoff)
	for (const sid of ["sess-1", "sess-2"]) {
		appendFailure(memDir, {
			harness: "test",
			sessionId: sid,
			tool: "bash",
			command: "npm run build",
			isError: true,
			exitCode: 1,
			outputTail: "error: EMFILE: too many open files at 42",
			cwd: "/repo",
			branch: "main",
			ts: now.toISOString(),
		});
	}

	// Seed 3 sessions with a repeating-uncovered failure still unresolved in latest handoff
	for (const sid of ["sess-1", "sess-2", "sess-3"]) {
		appendFailure(memDir, {
			harness: "test",
			sessionId: sid,
			tool: "bash",
			command: "npm test",
			isError: true,
			exitCode: 1,
			outputTail: "FAIL test/api.test.ts: ECONNREFUSED 127.0.0.1:5432",
			cwd: "/repo",
			branch: "main",
			ts: now.toISOString(),
		});
	}
	writeHandoff(memDir, { harness: "test", sessionId: "sess-3", cwd: "/repo", reason: "quit" }, now);

	const stubs = buildDistillPlan(memDir, now);
	assert.equal(stubs.length, 2);

	for (const stub of stubs) {
		assert.match(stub.filename, /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/);
		assert.ok(stub.indexLine.startsWith("- ["));
		assert.ok(stub.indexLine.includes(`](${stub.filename}) — `));
		assert.ok(stub.indexLine.includes("Read when:"));

		assert.equal(parseType(stub.markdown), "feedback");
		assert.equal(parseModified(stub.markdown), today);
		assert.match(stub.markdown, /^\s*node_type: memory$/m);
		assert.match(stub.markdown, /^source: scratchpad\/.+\.md$/m);
		assert.ok(stub.markdown.includes(stub.candidate.signature));
		assert.ok(stub.markdown.includes("- **Command**:"));
		assert.ok(stub.markdown.includes("## Observed tail"));
	}

	// Writing stubs and indexing them in MEMORY.md passes auditDir cleanly and covers the signatures
	const idxPath = join(memDir, "MEMORY.md");
	let idx = readFileSync(idxPath, "utf-8");
	for (const stub of stubs) {
		writeFileSync(join(memDir, stub.filename), stub.markdown, "utf-8");
		idx += `${stub.indexLine}\n`;
	}
	writeFileSync(idxPath, idx, "utf-8");

	const audit = auditDir(memDir);
	assert.ok(audit !== null);
	assert.deepEqual(audit.report.indexProblems, []);
	for (const f of audit.report.report) {
		assert.deepEqual(f.issues, [], `unexpected audit issue in ${f.name}: ${f.issues.join(", ")}`);
	}

	// Covered signatures are no longer proposed
	assert.deepEqual(buildDistillPlan(memDir, now), []);
});

test("buildDistillPlan avoids filename collisions with existing topic files and returns [] when empty", () => {
	const root = mkdtempSync(join(tmpdir(), "am-distill-col-"));
	const memDir = join(root, "memory");
	bootstrapMemoryHome(memDir);
	assert.deepEqual(buildDistillPlan(memDir), []);

	// Pre-create a topic file whose name collides with the slugified signature,
	// without containing the signature text so it remains uncovered.
	for (const sid of ["s1", "s2"]) {
		appendFailure(memDir, {
			harness: "test",
			sessionId: sid,
			tool: "bash",
			isError: true,
			exitCode: 1,
			outputTail: "error: unique-boom-failure",
			cwd: "/repo",
			branch: "main",
			ts: new Date().toISOString(),
		});
	}
	writeFileSync(join(memDir, "error-unique-boom-failure.md"), "---\nname: other\n---\nunrelated\n", "utf-8");

	const stubs = buildDistillPlan(memDir);
	assert.equal(stubs.length, 1);
	assert.equal(stubs[0].filename, "error-unique-boom-failure-2.md");
	assert.equal(collectLessonCandidates(memDir).length, 1);
	assert.deepEqual(collectLessonCandidates(join(root, "does-not-exist")), []);
});

test("findLessonCandidates respects custom limit cap and excludes 2-session failures still in latestUnresolved", () => {
	const sessions = [
		{ sessionId: "s1", file: "s1.md", entries: [entry("sig alpha"), entry("sig beta"), entry("sig unresolved")] },
		{ sessionId: "s2", file: "s2.md", entries: [entry("sig alpha"), entry("sig beta"), entry("sig unresolved")] },
		{ sessionId: "s3", file: "s3.md", entries: [entry("sig alpha")] },
	];
	// 'sig unresolved' only appeared in 2 sessions and is still unresolved -> excluded
	const all = findLessonCandidates({ sessions, latestUnresolved: ["sig unresolved"], topicContents: [] });
	assert.deepEqual(all.map((c) => c.signature), ["sig alpha", "sig beta"]);

	const lim1 = findLessonCandidates({ sessions, latestUnresolved: ["sig unresolved"], topicContents: [], limit: 1 });
	assert.equal(lim1.length, 1);
	assert.equal(lim1[0].signature, "sig alpha");

	const lim0 = findLessonCandidates({ sessions, latestUnresolved: ["sig unresolved"], topicContents: [], limit: 0 });
	assert.deepEqual(lim0, []);
});

test("cross-plan (Plan 1 + Plan 5): markResolved clears latestHandoff unresolved exclusion so distill emits resolution-pair", () => {
	const root = mkdtempSync(join(tmpdir(), "am-distill-res-"));
	const memDir = join(root, "memory");
	const now = new Date();
	bootstrapMemoryHome(memDir, now);

	for (const sid of ["s1", "s2"]) {
		appendFailure(memDir, {
			harness: "antigravity",
			sessionId: sid,
			tool: "run_command",
			command: "npm run lint",
			isError: true,
			exitCode: 1,
			outputTail: "error: lint-rule-boom",
			cwd: "/repo",
			branch: "main",
			ts: now.toISOString(),
		});
	}

	// Before resolution, s2 handoff marks it unresolved -> 2 sessions is excluded
	writeHandoff(memDir, { harness: "antigravity", sessionId: "s2", cwd: "/repo", reason: "stop" }, now);
	assert.deepEqual(collectLessonCandidates(memDir), []);
	assert.deepEqual(buildDistillPlan(memDir, now), []);

	// Resolving the command and rewriting handoff removes it from latestUnresolved -> becomes resolution-pair
	assert.equal(markResolved(memDir, "s2", "npm run lint", now.toISOString()), true);
	writeHandoff(memDir, { harness: "antigravity", sessionId: "s2", cwd: "/repo", reason: "stop" }, new Date(now.getTime() + 60_000));
	const candidates = collectLessonCandidates(memDir);
	assert.equal(candidates.length, 1);
	assert.equal(candidates[0].kind, "resolution-pair");
	const stubs = buildDistillPlan(memDir, now);
	assert.equal(stubs.length, 1);
	assert.equal(stubs[0].candidate.kind, "resolution-pair");
});

test("collectLessonCandidates and buildDistillPlan fail open on missing/unreadable memoryDir and handle command-less entries", () => {
	const root = mkdtempSync(join(tmpdir(), "am-distill-fail-"));
	const missing = join(root, "missing");
	assert.deepEqual(collectLessonCandidates(missing), []);
	assert.deepEqual(buildDistillPlan(missing), []);

	const locked = join(root, "locked");
	bootstrapMemoryHome(locked);
	for (const sid of ["s1", "s2"]) {
		appendFailure(locked, {
			harness: "test",
			sessionId: sid,
			tool: "bash",
			isError: true,
			exitCode: 1,
			outputTail: "   ",
			cwd: "/repo",
			branch: "main",
			ts: new Date().toISOString(),
		});
	}
	// Command-less, tail-less entry omits Command and Observed tail sections
	const stubs = buildDistillPlan(locked);
	assert.equal(stubs.length, 1);
	assert.ok(!stubs[0].markdown.includes("- **Command**:"));
	assert.ok(!stubs[0].markdown.includes("## Observed tail"));

	// Unreadable directory fails open to [] (POSIX chmod 000)
	if (process.platform !== "win32") {
		chmodSync(locked, 0o000);
		try {
			assert.deepEqual(collectLessonCandidates(locked), []);
			assert.deepEqual(buildDistillPlan(locked), []);
		} finally {
			chmodSync(locked, 0o755);
		}
	}
});

test("consolidateLessons closes the dreaming loop: promotes resolved failures, passes audit, enables recall, and is idempotent", () => {
	const root = mkdtempSync(join(tmpdir(), "am-dream-loop-"));
	const memDir = join(root, "memory");
	const now = new Date();
	bootstrapMemoryHome(memDir, now);

	// 1-session failure only -> admission control skips it
	appendFailure(memDir, {
		harness: "test",
		sessionId: "s1",
		tool: "bash",
		command: "npm run build",
		isError: true,
		exitCode: 1,
		outputTail: "ERR_MODULE_NOT_FOUND cannot find package vite-plugin-foo",
		cwd: "/repo",
		branch: "main",
		ts: now.toISOString(),
	});
	const r0 = consolidateLessons(memDir, { now });
	assert.equal(r0.added.length, 0);
	assert.equal(r0.skippedReason, "no-candidates");

	// Session 2 repeats the same failure, then resolves it
	appendFailure(memDir, {
		harness: "test",
		sessionId: "s2",
		tool: "bash",
		command: "npm run build",
		isError: true,
		exitCode: 1,
		outputTail: "ERR_MODULE_NOT_FOUND cannot find package vite-plugin-foo",
		cwd: "/repo",
		branch: "main",
		ts: now.toISOString(),
	});
	markResolved(memDir, "s2", "npm run build", now.toISOString());
	writeHandoff(memDir, { harness: "test", sessionId: "s2", cwd: "/repo", reason: "done" }, now);

	// Consolidation writes lessons-learned.md + updates MEMORY.md
	const r1 = consolidateLessons(memDir, { now });
	assert.equal(r1.added.length, 1);
	assert.equal(r1.total, 1);
	assert.equal(r1.evicted, 0);
	assert.ok(r1.file?.endsWith(LESSONS_FILE));

	// Passes auditDir with 0 issues
	const audit = auditDir(memDir, now);
	assert.ok(audit);
	assert.deepEqual(audit.report.indexProblems, []);
	assert.equal(audit.report.report.filter((f) => f.issues.length > 0).length, 0);

	// Session 3: event-time recall immediately finds the consolidated lesson!
	const recall = findRecall(memDir, "err_module_not_found cannot find package vite-plugin-foo");
	assert.ok(recall.length > 0);
	assert.equal(recall[0].file, LESSONS_FILE);

	// Idempotency: second run adds 0
	const r2 = consolidateLessons(memDir, { now });
	assert.equal(r2.added.length, 0);
	assert.equal(r2.skippedReason, "no-candidates");
});

test("consolidateLessons enforces FIFO cap, protects manually edited entries, and honors opt-out env", (t) => {
	t.after(() => { delete process.env.AGENT_MEMORY_AUTO_CONSOLIDATE; });
	const root = mkdtempSync(join(tmpdir(), "am-dream-cap-"));
	const memDir = join(root, "memory");
	const now = new Date();
	bootstrapMemoryHome(memDir, now);

	const seedResolved = (sig: string, sA: string, sB: string) => {
		for (const sid of [sA, sB]) {
			appendFailure(memDir, {
				harness: "test",
				sessionId: sid,
				tool: "bash",
				command: "cmd",
				isError: true,
				exitCode: 1,
				outputTail: sig,
				cwd: "/repo",
				branch: "main",
				ts: now.toISOString(),
			});
		}
	};

	// Opt-out env disables consolidation
	seedResolved("ERROR alpha_one_unique failure", "a1", "a2");
	process.env.AGENT_MEMORY_AUTO_CONSOLIDATE = "0";
	const disabled = consolidateLessons(memDir, { now, respectEnv: true });
	assert.equal(disabled.skippedReason, "disabled");
	delete process.env.AGENT_MEMORY_AUTO_CONSOLIDATE;

	// Seed 2 lessons with maxLessons = 2
	seedResolved("ERROR beta_two_unique failure", "b1", "b2");
	const first = consolidateLessons(memDir, { now, maxLessons: 2 });
	assert.equal(first.total, 2);

	// User manually edits the first entry (removing "- status: auto-captured"), protecting it
	const lp = join(memDir, LESSONS_FILE);
	const edited = readFileSync(lp, "utf-8").replace("- status: auto-captured", "- fix: manually verified solution");
	writeFileSync(lp, edited, "utf-8");

	// Add a 3rd lesson: FIFO must evict the 2nd (auto-captured) entry, NEVER the user-edited 1st entry!
	seedResolved("ERROR gamma_three_unique failure", "c1", "c2");
	const second = consolidateLessons(memDir, { now, maxLessons: 2 });
	assert.equal(second.added.length, 1);
	assert.equal(second.evicted, 1);
	assert.equal(second.total, 2);

	const after = readFileSync(lp, "utf-8");
	assert.match(after, /manually verified solution/, "user-edited entry must be protected from FIFO eviction");
	assert.match(after, /gamma_three_unique/);
});
