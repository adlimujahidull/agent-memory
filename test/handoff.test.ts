import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFailure, listSessions, markResolved, readSession } from "../src/core/scratchpad.ts";
import { kickoffPointer, latestHandoff, renderHandoff, writeHandoff } from "../src/core/handoff.ts";

const INPUT = { harness: "pi", sessionId: "sess1", cwd: "/x", reason: "quit" };
function homeWithEntries() {
	const dir = mkdtempSync(join(tmpdir(), "am-handoff-"));
	appendFailure(dir, { harness: "pi", sessionId: "sess1", tool: "bash", command: "npm test",
		isError: true, exitCode: 1, outputTail: "FAIL a\nAssertionError", cwd: "/x", branch: "main", ts: "2026-10-07T14:00:00Z" });
	appendFailure(dir, { harness: "pi", sessionId: "sess1", tool: "bash", command: "npm i",
		isError: true, exitCode: 1, outputTail: "npm ERR! code ETIMEDOUT", cwd: "/x", branch: "main", ts: "2026-10-07T14:30:00Z" });
	return dir;
}

test("renderHandoff splits unresolved vs earlier by the 10-minute window", () => {
	const dir = homeWithEntries();
	const entries = readSession(listSessions(dir)[0].file);
	const out = renderHandoff(INPUT, entries, new Date("2026-10-07T14:31:00Z"));
	assert.match(out, /## Unresolved[\s\S]*ETIMEDOUT/i);
	assert.match(out, /## Earlier failures[\s\S]*AssertionError/i);
	assert.ok(out.length <= 2048);
});
test("writeHandoff returns null when the session has no failures", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-handoff-"));
	assert.equal(writeHandoff(dir, INPUT), null);
});
test("writeHandoff writes frontmatter; latestHandoff + kickoffPointer read it back", () => {
	const dir = homeWithEntries();
	const path = writeHandoff(dir, INPUT, new Date("2026-10-07T14:31:00Z"))!;
	assert.match(readFileSync(path, "utf-8"), /unresolved: 1/);
	const latest = latestHandoff(dir)!;
	assert.equal(latest.unresolved, 1);
	assert.match(latest.topSignature, /etimedout/);
	const ptr = kickoffPointer(dir, new Date("2026-10-07T15:00:00Z"))!;
	assert.match(ptr, /unresolved failure/);
	assert.ok(ptr.split("\n").length <= 3);
});
test("kickoffPointer returns null for handoffs older than 48h", () => {
	const dir = homeWithEntries();
	writeHandoff(dir, INPUT, new Date("2026-10-05T14:31:00Z"));
	assert.equal(kickoffPointer(dir, new Date("2026-10-08T15:00:00Z")), null);
});

test("the suggested top unresolved failure is the most recently seen, not the first-created", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-handoff-"));
	const ev = (command: string, outputTail: string, ts: string) => ({ harness: "pi", sessionId: "sess1", tool: "bash", command,
		isError: true, exitCode: 1, outputTail, cwd: "/x", branch: "main", ts });
	// A is created first; B is created second but seen again last → B must be the top item.
	appendFailure(dir, ev("npm test", "FAIL a\nAssertionError", "2026-10-07T14:00:00Z"));
	appendFailure(dir, ev("npm i", "npm ERR! code ETIMEDOUT", "2026-10-07T14:05:00Z"));
	appendFailure(dir, ev("npm test", "FAIL a\nAssertionError", "2026-10-07T14:12:00Z"));
	appendFailure(dir, ev("npm i", "npm ERR! code ETIMEDOUT", "2026-10-07T14:20:00Z"));
	const out = renderHandoff(INPUT, readSession(listSessions(dir)[0].file), new Date("2026-10-07T14:21:00Z"));
	assert.match(out, /top_signature: "npm err! code etimedout"/);
	assert.match(out, /## Unresolved[\s\S]*1\. \[[^\]]+\] npm err! code etimedout/);
});

test("resolved entries are excluded from unresolved; all-resolved produces unresolved: 0 and null kickoffPointer", () => {
	const dir = homeWithEntries();
	// Both failures are resolved (AssertionError earlier, ETIMEDOUT recent)
	assert.equal(markResolved(dir, "sess1", "npm test", "2026-10-07T14:05:00Z"), true);
	assert.equal(markResolved(dir, "sess1", "npm i", "2026-10-07T14:31:00Z"), true);
	const file = writeHandoff(dir, INPUT, new Date("2026-10-07T14:32:00Z"))!;
	const text = readFileSync(file, "utf-8");
	assert.match(text, /^unresolved: 0$/m);
	assert.match(text, /^top_signature: ""$/m);
	assert.match(text, /\(no unresolved failures\)/);
	assert.equal(kickoffPointer(dir, new Date("2026-10-07T14:35:00Z")), null);
});

test("resolving only the latest command leaves earlier un-resolved command out of window or open command in unresolved", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-handoff-"));
	appendFailure(dir, { harness: "pi", sessionId: "sess1", tool: "bash", command: "npm test",
		isError: true, exitCode: 1, outputTail: "FAIL a\nAssertionError", cwd: "/x", branch: "main", ts: "2026-10-07T14:28:00Z" });
	appendFailure(dir, { harness: "pi", sessionId: "sess1", tool: "bash", command: "npm i",
		isError: true, exitCode: 1, outputTail: "npm ERR! code ETIMEDOUT", cwd: "/x", branch: "main", ts: "2026-10-07T14:30:00Z" });
	assert.equal(markResolved(dir, "sess1", "npm i", "2026-10-07T14:31:00Z"), true);
	const file = writeHandoff(dir, INPUT, new Date("2026-10-07T14:32:00Z"))!;
	const text = readFileSync(file, "utf-8");
	assert.match(text, /^unresolved: 1$/m);
	assert.match(text, /assertionerror/);
});
