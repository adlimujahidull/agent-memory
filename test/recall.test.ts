import { deepStrictEqual, equal, ok } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	findRecall,
	isSignatureCovered,
	matchTopicSignature,
	renderRecall,
	signatureCore,
	tokenizeSignature,
	topicFiles,
} from "../src/core/recall.ts";

// Full normalized signature INCLUDING the "error: " prefix and number → "#"
// normalization. Topic bodies below quote it verbatim — that is what a
// promoted lesson looks like (the sig line copied into the topic).
const SIG = "error: emfile: too many open files at #";

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "am-recall-"));
	writeFileSync(join(dir, "tools.md"), "---\nname: tools\ntags:\n  - type/reference\n---\n\n# Tools\n\nerror: emfile: too many open files at # — raise `ulimit -n` before running the bundler. The last run failed.\n", "utf-8");
	writeFileSync(join(dir, "MEMORY.md"), "# index\n", "utf-8");
	writeFileSync(join(dir, "NOW.md"), "# now\n", "utf-8");
	writeFileSync(join(dir, "backup-old.md"), "error: emfile: too many open files at #\n", "utf-8");
	mkdirSync(join(dir, "scratchpad"), { recursive: true });
	writeFileSync(join(dir, "scratchpad", "s1.md"), "error: emfile: too many open files at #\n", "utf-8");
	return dir;
}

test("findRecall matches topic bodies on the signature core, excluding index/digest/backup/scratchpad", () => {
	const hits = findRecall(home(), SIG);
	equal(hits.length, 1);
	equal(hits[0].file, "tools.md");
	ok(hits[0].line.toLowerCase().includes("emfile"));
});

test("findRecall ignores degenerate cores that substring-match prose", () => {
	deepStrictEqual(findRecall(home(), "failed"), []);
});

test("findRecall is budget-capped", () => {
	const dir = home();
	writeFileSync(join(dir, "second.md"), "error: emfile: too many open files at # again\n", "utf-8");
	writeFileSync(join(dir, "third.md"), "error: emfile: too many open files at # again\n", "utf-8");
	equal(findRecall(dir, SIG, { maxHits: 2 }).length, 2);
});

test("findRecall fail-open: unreadable dir → []", () => {
	deepStrictEqual(findRecall(join(tmpdir(), "nope-does-not-exist"), SIG), []);
});

test("signatureCore is stable and lowercase", () => {
	equal(signatureCore(SIG), SIG.slice(0, 40));
});

test("renderRecall is a one-line pointer, null on empty", () => {
	equal(renderRecall([]), null);
	const out = renderRecall([{ file: "tools.md", line: "EMFILE: too many open files — raise ulimit" }]);
	ok(out!.startsWith("Known fix"));
	ok(out!.includes("tools.md"));
	ok(out!.length <= 400);
});

test("topicFiles filters out MEMORY.md, NOW.md, backup-*, and non-md files; fails open on missing dir", () => {
	const dir = home();
	writeFileSync(join(dir, "notes.txt"), "ignored", "utf-8");
	deepStrictEqual(topicFiles(dir), ["tools.md"]);
	deepStrictEqual(topicFiles(join(tmpdir(), "am-missing-topic-dir")), []);
});

test("tokenizeSignature extracts unique lowercase >=4-char tokens and filters noise words", () => {
	deepStrictEqual(
		tokenizeSignature("ERROR: EMFILE: too many open files at #; command failed status exit unknown from this that with file line"),
		["emfile", "many", "open", "files"],
	);
	deepStrictEqual(
		tokenizeSignature("ERR_MODULE_NOT_FOUND module err_module_not_found vite-plugin"),
		["err_module_not_found", "module", "vite-plugin"],
	);
	deepStrictEqual(tokenizeSignature("error failed status exit"), []);
});

test("matchTopicSignature: fast-path substring and token-overlap fallback with best-line selection", () => {
	const paraphrased = [
		"# Build Notes",
		"Seeing too many open files in CI?",
		"When EMFILE happens because too many open files exist, raise ulimit -n.",
	].join("\n");

	// Exact signature core absent, 4 tokens -> threshold ceil(4 * 0.6) = 3; line 3 matches all 4
	const hit = matchTopicSignature(paraphrased, SIG);
	ok(hit !== null);
	equal(hit.line, "When EMFILE happens because too many open files exist, raise ulimit -n.");

	// Short exact fast-path (>= 10 chars, < 3 tokens) still works
	const npmHit = matchTopicSignature("fix: npm err! etimedout behind proxy", "npm err! etimedout");
	ok(npmHit !== null);
	ok(npmHit.line.includes("etimedout"));
});

test("matchTopicSignature & findRecall reject false positives below token count/ratio thresholds", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-recall-fp-"));
	writeFileSync(
		join(dir, "docker.md"),
		"# Docker\n\nOnly mentions docker and bridge here.\n",
		"utf-8",
	);
	// 4 tokens: docker, bridge, network, timeout -> needs ceil(4 * 0.6) = 3; only 2 match
	const sig4 = "error: docker bridge network timeout";
	equal(matchTopicSignature("Only mentions docker and bridge here.", sig4), null);
	deepStrictEqual(findRecall(dir, sig4), []);

	// < 3 meaningful tokens (only "docker" and "bridge", plus noise words)
	const sig2 = "error: docker failed with bridge status";
	equal(matchTopicSignature("Only mentions docker and bridge here.", sig2), null);
	deepStrictEqual(findRecall(dir, sig2), []);

	// Paraphrased 3-of-4 match in findRecall succeeds
	writeFileSync(
		join(dir, "network.md"),
		"# Network\n\ndocker bridge hit a timeout waiting for daemon\n",
		"utf-8",
	);
	const hits = findRecall(dir, sig4);
	equal(hits.length, 1);
	equal(hits[0].file, "network.md");
	ok(hits[0].line.includes("timeout"));
});

test("isSignatureCovered matches fast-path, token-overlap, and rejects uncovered/degenerate signatures", () => {
	const topics = ["When EMFILE happens because too many open files exist, raise ulimit -n."];
	equal(isSignatureCovered(SIG, topics), true);
	equal(isSignatureCovered("error: docker bridge network timeout", topics), false);
	equal(isSignatureCovered("failed", ["the build failed yesterday"]), false);
	equal(isSignatureCovered("", topics), false);
});

test("findRecall skips expired and superseded topic files", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-recall-inactive-"));
	writeFileSync(
		join(dir, "expired.md"),
		`---\nname: expired\nvalid_until: 2026-09-01\n---\n${SIG} — old temporary workaround\n`,
		"utf-8",
	);
	writeFileSync(
		join(dir, "old-fix.md"),
		`---\nname: old-fix\n---\n${SIG} — outdated fix\n`,
		"utf-8",
	);
	writeFileSync(
		join(dir, "new-fix.md"),
		`---\nname: new-fix\nvalid_until: 2026-12-31\nsupersedes:\n  - old-fix.md\n---\n${SIG} — current fix\n`,
		"utf-8",
	);
	const hits = findRecall(dir, SIG, { today: "2026-09-14" });
	equal(hits.length, 1);
	equal(hits[0].file, "new-fix.md");
	ok(hits[0].line.includes("current fix"));
});
