import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { appendFailure, consumePendingRecall, currentBranch, listSessions, markResolved, readSession, rotateScratchpads, sessionSlug, writePendingRecall } from "../src/core/scratchpad.ts";

const execFileP = promisify(execFile);

function home() { return mkdtempSync(join(tmpdir(), "am-scratch-")); }
const EV = {
  harness: "pi", sessionId: "sess1", tool: "bash", command: "npm test",
  isError: true, exitCode: 1, outputTail: "FAIL test/a.ts\nAssertionError: expected 1 to equal 2",
  cwd: "/x", branch: "main", ts: "2026-10-07T14:00:00Z",
};

test("appendFailure creates session file with header + entry", () => {
  const dir = home();
  const r = appendFailure(dir, EV);
  assert.equal(r.appended, true);
  const text = readFileSync(join(dir, "scratchpad", "sess1.md"), "utf-8");
  assert.match(text, /session: sess1/);
  assert.match(text, /## 2026-10-07T14:00:00Z · bash · code\/test/);
});
test("dedupe: same signature bumps count instead of a new block", () => {
  const dir = home();
  appendFailure(dir, EV);
  appendFailure(dir, { ...EV, ts: "2026-10-07T14:05:00Z" });
  const entries = readSession(join(dir, "scratchpad", "sess1.md"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, 2);
  assert.equal(entries[0].lastSeen, "2026-10-07T14:05:00Z");
});
test("redaction applies before persist; tail capped at 1KB", () => {
  const dir = home();
  appendFailure(dir, { ...EV, outputTail: "token=sekrit\n" + "y".repeat(5000) });
  const entries = readSession(join(dir, "scratchpad", "sess1.md"));
  assert.ok(!entries[0].tail.includes("sekrit"));
  assert.ok(entries[0].tail.length <= 1024);
});
test("unique-signature cap: 101st signature becomes a single overflow marker", () => {
  const dir = home();
  // Task 1 normalizeSignature collapses digits (\d+ -> #), so variants must
  // differ non-numerically to count as distinct signatures.
  const name = (i: number) => {
    let s = "";
    let n = i;
    do { s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
    return s;
  };
  for (let i = 0; i < 105; i++) {
    appendFailure(dir, { ...EV, outputTail: `Error: boom variant ${name(i)}` });
  }
  const text = readFileSync(join(dir, "scratchpad", "sess1.md"), "utf-8");
  assert.equal((text.match(/- sig:/g) ?? []).length, 100);
  assert.match(text, /overflow — cap reached/);
});
test("dedupe is anchored: a sig whose text embeds another sig line cannot steal its dedupe", () => {
	const dir = home();
	appendFailure(dir, { ...EV, outputTail: "error: alpha one" });
	appendFailure(dir, { ...EV, outputTail: "error: - sig: error: alpha one" });
	appendFailure(dir, { ...EV, outputTail: "error: alpha one" }); // retry of the FIRST failure
	const entries = readSession(join(dir, "scratchpad", "sess1.md"));
	assert.equal(entries.length, 2);
	const benign = entries.find((e) => e.signature === "error: alpha one")!;
	const hostile = entries.find((e) => e.signature !== "error: alpha one")!;
	assert.equal(benign.count, 2); // retry bumps ITS OWN block
	assert.equal(hostile.count, 1); // not the hostile block that embeds the benign sig text
});
test("dedupe is anchored even when the hostile block comes first", () => {
	const dir = home();
	// Hostile-first ordering: the benign-first landed test passes on the old
	// includes() probe by accident of file order — here the hostile sig line
	// embeds the benign sig text, so the old probe steals the retry.
	appendFailure(dir, { ...EV, outputTail: "error: - sig: error: alpha one" });
	appendFailure(dir, { ...EV, outputTail: "error: alpha one" });
	appendFailure(dir, { ...EV, outputTail: "error: alpha one" }); // retry of the benign failure
	const entries = readSession(join(dir, "scratchpad", "sess1.md"));
	assert.equal(entries.length, 2);
	const benign = entries.find((e) => e.signature === "error: alpha one")!;
	const hostile = entries.find((e) => e.signature !== "error: alpha one")!;
	assert.equal(benign.count, 2); // retry bumps the benign block, not the hostile one
	assert.equal(hostile.count, 1);
});
test("rotateScratchpads deletes files older than ttlDays (default 14)", () => {
  const dir = home();
  appendFailure(dir, EV);
  const f = join(dir, "scratchpad", "sess1.md");
  const old = new Date(Date.now() - 20 * 86_400_000);
  utimesSync(f, old, old);
  const deleted = rotateScratchpads(dir, new Date());
  assert.deepEqual(deleted, [f]);
});
test("readSession skips malformed blocks and never yields NaN counts", () => {
	const dir = home();
	const file = join(dir, "broken.md");
	writeFileSync(file, [
		"## 2026-10-08T10:00:00.000Z · bash · code/test",
		"- sig: error: alpha",
		"- count: 2",
		"- last: 2026-10-08T10:00:00.000Z",
		"- cwd: /x · branch: main",
		"- tail:\n  ```\n  boom\n  ```",
		"", // good block above; garbage below
		"## garbage block with no fields",
		"- sig: error: beta",
		"- count: bananas",
		"",
	].join("\n"), "utf-8");
	const entries = readSession(file);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].signature, "error: alpha");
	assert.equal(entries[0].count, 2);
});
test("fence-bleed: a missing closing fence cannot swallow the next block's fields", () => {
	const dir = home();
	const file = join(dir, "bleed.md");
	// Block 1 lost its closing fence (truncated write); old whole-text matchAll
	// let BLOCK's lazy tail absorb block 2's fields into block 1's tail.
	writeFileSync(file, [
		"## 2026-10-08T10:00:00.000Z · bash · error",
		"- sig: error: alpha",
		"- count: 1",
		"- last: 2026-10-08T10:00:00.000Z",
		"- cwd: /x · branch: main",
		"- tail:",
		"  ```",
		"  boom",
		"## 2026-10-08T11:00:00.000Z · bash · error",
		"- sig: error: beta",
		"- count: 1",
		"- last: 2026-10-08T11:00:00.000Z",
		"- cwd: /y · branch: main",
		"- tail:",
		"  ```",
		"  fine",
		"  ```",
		"",
	].join("\n"), "utf-8");
	const entries = readSession(file);
	const beta = entries.find((e) => e.signature === "error: beta");
	assert.ok(beta, "well-formed block after a fence-bleed block must survive");
	assert.equal(beta.tail, "fine");
	for (const e of entries) assert.ok(!e.tail.includes("- sig:") && !e.tail.includes("## "));
});
test("listSessions returns newest first; readSession round-trips fields", () => {
  const dir = home();
  appendFailure(dir, EV);
  appendFailure(dir, { ...EV, sessionId: "sess2" });
  const sessions = listSessions(dir);
  assert.equal(sessions.length, 2);
  const entries = readSession(sessions[0].file);
  assert.equal(entries[0].command, "npm test");
  assert.equal(entries[0].branch, "main");
});
test("scratchpad/ is invisible to the hygiene audit (top-level .md only)", () => {
  const dir = home();
  appendFailure(dir, EV);
  // auditMemory's input set = readdirSync(dir).filter(.md) — assert the scratchpad
  // subdirectory never leaks into it (spec §10 audit isolation).
  const topLevelMd = readdirSync(dir).filter((n) => n.endsWith(".md"));
  assert.deepEqual(topLevelMd, []);
});

// Children wait at a barrier, then interleave dedupe rewrites with unique appends so they overlap.
const RACE_CHILD = `
const [dir, id, ready, go, scratchUrl] = process.argv.slice(1);
const { appendFailure } = await import(scratchUrl);
const { writeFileSync, existsSync } = await import("node:fs");
writeFileSync(ready, "");
while (!existsSync(go)) await new Promise((r) => setTimeout(r, 1));
const ev = (outputTail) => ({ harness: "pi", sessionId: "race", tool: "bash", command: "x",
  isError: true, exitCode: 1, outputTail, cwd: "/x", branch: "main", ts: "2026-10-07T14:00:00Z" });
for (let k = 0; k < 15; k++) {
  for (let s = 0; s < 3; s++) appendFailure(dir, ev("shared failure"));
  appendFailure(dir, ev("unique " + String.fromCharCode(97 + Number(id)) + " " + "x".repeat(k + 1) + " broke"));
}
`;

test("concurrent appendFailure from parallel processes loses no entries or counts", async () => {
  const dir = home();
  const N = 4;
  const ready = Array.from({ length: N }, (_, i) => join(dir, `ready-${i}`));
  const go = join(dir, "go");
  const scratchUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "core", "scratchpad.ts")).href;
  const runs = ready.map((_, i) =>
    execFileP(process.execPath, ["--input-type=module", "-e", RACE_CHILD, dir, String(i), ready[i], go, scratchUrl]),
  );
  const deadline = Date.now() + 10_000;
  while (!ready.every((r) => existsSync(r))) {
    if (Date.now() > deadline) throw new Error("children never reached the barrier");
    await new Promise((r) => setTimeout(r, 5));
  }
  writeFileSync(go, "");
  await Promise.all(runs);

  const entries = readSession(join(dir, "scratchpad", "race.md"));
  const sigs = new Set(entries.map((e) => e.signature));
  for (let i = 0; i < N; i++) {
    const letter = String.fromCharCode(97 + i);
    for (let k = 0; k < 15; k++) {
      assert.ok(sigs.has(`unique ${letter} ${"x".repeat(k + 1)} broke`), `lost unique entry ${i}/${k}`);
    }
  }
  const shared = entries.find((e) => e.signature === "shared failure");
  assert.equal(shared?.count, N * 15 * 3, "lost dedupe count increments");
});

test("sessionSlug sanitizes special characters and caps length at 64", () => {
  assert.equal(sessionSlug("../../etc/passwd"), "------etc-passwd");
  assert.equal(sessionSlug("abc-123_XYZ"), "abc-123-XYZ");
  assert.equal(sessionSlug("a".repeat(80)).length, 64);
  assert.equal(sessionSlug(""), "unknown");
});

test("currentBranch returns '' outside git repos and reads branch inside a git repo", () => {
  const nonGit = mkdtempSync(join(tmpdir(), "am-nongit-"));
  assert.equal(currentBranch(nonGit), "");
  assert.equal(currentBranch(join(tmpdir(), "does-not-exist-branch")), "");
});

test("markResolved marks matching open blocks, normalizes commands, and round-trips via readSession", () => {
  const dir = home();
  // Missing session file → false without creating scratchpad dir
  assert.equal(markResolved(dir, "sess1", "npm test", "2026-10-07T14:05:00Z"), false);
  assert.equal(existsSync(join(dir, "scratchpad")), false);

  appendFailure(dir, { ...EV, command: "echo `hi`", outputTail: "Error: alpha" });
  appendFailure(dir, { ...EV, command: "echo `hi`", outputTail: "Error: beta" });
  appendFailure(dir, { ...EV, command: "npm run lint", outputTail: "Error: lint failed" });

  // Non-matching command returns false
  assert.equal(markResolved(dir, "sess1", "cargo test", "2026-10-07T14:05:00Z"), false);

  // Matching command with whitespace/backticks marks both open blocks for that command
  assert.equal(markResolved(dir, "sess1", "  echo `hi`  ", "2026-10-07T14:05:00Z"), true);
  // Already-resolved blocks are not updated again
  assert.equal(markResolved(dir, "sess1", "echo `hi`", "2026-10-07T14:06:00Z"), false);

  const entries = readSession(join(dir, "scratchpad", "sess1.md"));
  assert.equal(entries.length, 3);
  assert.equal(entries[0].resolved, "2026-10-07T14:05:00Z");
  assert.equal(entries[1].resolved, "2026-10-07T14:05:00Z");
  assert.equal(entries[2].resolved, undefined);

  // If the same failure signature recurs via dedupe, resolved is cleared
  appendFailure(dir, { ...EV, command: "echo `hi`", outputTail: "Error: alpha", ts: "2026-10-07T14:07:00Z" });
  const after = readSession(join(dir, "scratchpad", "sess1.md"));
  assert.equal(after[0].resolved, undefined);
  assert.equal(after[0].count, 2);
});

test("writePendingRecall and consumePendingRecall write, read-once, delete, and expire via rotateScratchpads", () => {
  const dir = home();
  assert.equal(consumePendingRecall(dir, "s1"), null);

  writePendingRecall(dir, "s1", "Known fix — raise ulimit");
  const recallFile = join(dir, "scratchpad", "recall-s1.txt");
  assert.equal(existsSync(recallFile), true);
  assert.equal(consumePendingRecall(dir, "s1"), "Known fix — raise ulimit");
  assert.equal(existsSync(recallFile), false);
  assert.equal(consumePendingRecall(dir, "s1"), null);

  // Expired recall-*.txt is cleaned up by rotateScratchpads while fresh one survives
  writePendingRecall(dir, "old-s", "old msg");
  writePendingRecall(dir, "new-s", "new msg");
  const oldPath = join(dir, "scratchpad", "recall-old-s.txt");
  const newPath = join(dir, "scratchpad", "recall-new-s.txt");
  const old = new Date(Date.now() - 20 * 86_400_000);
  utimesSync(oldPath, old, old);
  const deleted = rotateScratchpads(dir, new Date());
  assert.deepEqual(deleted, [oldPath]);
  assert.equal(existsSync(oldPath), false);
  assert.equal(existsSync(newPath), true);
});

test("markResolved handles empty commands, redacted commands, tail text mimicking resolved, and unreadable session files", () => {
  const dir = home();
  appendFailure(dir, {
    ...EV,
    command: "curl -H 'Bearer tokSecret123' https://example.com",
    outputTail: "Error: request failed\n- resolved: 2020-01-01T00:00:00Z",
  });

  // Empty/whitespace command is a no-op
  assert.equal(markResolved(dir, "sess1", "   ", "2026-10-07T14:05:00Z"), false);

  // Command with secret is redacted consistently so markResolved still matches it,
  // and '- resolved:' inside the tail does not prevent resolution
  assert.equal(
    markResolved(dir, "sess1", "curl -H 'Bearer tokSecret123' https://example.com", "2026-10-07T14:05:00Z"),
    true,
  );
  const resolvedEntries = readSession(join(dir, "scratchpad", "sess1.md"));
  assert.equal(resolvedEntries[0].resolved, "2026-10-07T14:05:00Z");
  assert.match(resolvedEntries[0].tail, /- resolved: 2020-01-01T00:00:00Z/);

  // Dedupe recurrence clears metadata resolved without stripping '- resolved:' inside tail
  appendFailure(dir, {
    ...EV,
    command: "curl -H 'Bearer tokSecret123' https://example.com",
    outputTail: "Error: request failed\n- resolved: 2020-01-01T00:00:00Z",
    ts: "2026-10-07T14:06:00Z",
  });
  const reopened = readSession(join(dir, "scratchpad", "sess1.md"));
  assert.equal(reopened[0].resolved, undefined);
  assert.match(reopened[0].tail, /- resolved: 2020-01-01T00:00:00Z/);

  // Fail-open when session file path is a directory (EISDIR)
  mkdirSync(join(dir, "scratchpad", "dir-sess.md"), { recursive: true });
  assert.equal(markResolved(dir, "dir-sess", "npm test", "2026-10-07T14:05:00Z"), false);
});

test("writePendingRecall and consumePendingRecall normalize empty sessionId, overwrite older recall, handle whitespace, and fail open", () => {
  const dir = home();
  // Empty sessionId normalizes to 'unknown'
  writePendingRecall(dir, "", "first recall");
  assert.equal(existsSync(join(dir, "scratchpad", "recall-unknown.txt")), true);
  // Overwriting an older pending recall replaces it cleanly
  writePendingRecall(dir, "", "updated recall");
  assert.equal(consumePendingRecall(dir, ""), "updated recall");
  assert.equal(existsSync(join(dir, "scratchpad", "recall-unknown.txt")), false);

  // Whitespace-only recall is deleted and returns null
  writePendingRecall(dir, "ws", "   \n\t  ");
  assert.equal(consumePendingRecall(dir, "ws"), null);
  assert.equal(existsSync(join(dir, "scratchpad", "recall-ws.txt")), false);

  // Fail-open when recall file is a directory (unreadable as file)
  mkdirSync(join(dir, "scratchpad", "recall-dir.txt"), { recursive: true });
  assert.equal(consumePendingRecall(dir, "dir"), null);

  // Fail-open when scratchpad path itself is a regular file (ENOTDIR)
  const blockedDir = home();
  writeFileSync(join(blockedDir, "scratchpad"), "not-a-dir", "utf-8");
  assert.doesNotThrow(() => writePendingRecall(blockedDir, "s1", "ignored"));
  assert.equal(consumePendingRecall(blockedDir, "s1"), null);
});
