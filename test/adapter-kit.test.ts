import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	backupIfEdited,
	backupOnce,
	isFreshRender,
	matchesStamp,
	readRequiredText,
	readText,
	recordEdit,
	recordFile,
	stampRendered,
	strayMemoryPaths,
	strayPathsCheck,
	withManifestRecord,
	type Ctx,
} from "../src/core/adapter-kit.ts";
import { loadManifest, loadManifestChecked, saveManifest } from "../src/core/manifest.ts";
import { markers, upsertMarkedBlock } from "../src/core/marked.ts";

function tmp() {
	return mkdtempSync(join(tmpdir(), "am-akit-"));
}

test("readText returns contents, or null when missing/unreadable", () => {
	const d = tmp();
	const f = join(d, "a.txt");
	writeFileSync(f, "hello", "utf-8");
	assert.equal(readText(f), "hello");
	assert.equal(readText(join(d, "missing.txt")), null);
	mkdirSync(join(d, "dir"));
	assert.equal(readText(join(d, "dir")), null);
});

test("readRequiredText returns '' when missing, contents when file, throws loudly when directory", () => {
	const d = tmp();
	assert.equal(readRequiredText(join(d, "absent.txt")), "");
	const f = join(d, "ok.txt");
	writeFileSync(f, "data", "utf-8");
	assert.equal(readRequiredText(f), "data");
	const dir = join(d, "sub");
	mkdirSync(dir);
	assert.throws(() => readRequiredText(dir), /cannot read/);
});

test("backupOnce backs up pre-existing file once per manifest record and skips created/missing files", () => {
	const d = tmp();
	const target = join(d, "target.json");
	const ctx: Ctx = { root: d, record: { files: [], edits: [] }, lines: [] };

	// Missing file -> undefined
	assert.equal(backupOnce(ctx, target, "file"), undefined);

	// Existing file -> creates backup and returns path
	writeFileSync(target, "v1", "utf-8");
	const b1 = backupOnce(ctx, target, "edit");
	assert.ok(b1 && existsSync(b1));
	assert.equal(readFileSync(b1, "utf-8"), "v1");

	// Recorded with backupPath -> subsequent backupOnce returns undefined
	recordEdit(ctx, target, "json", b1);
	assert.equal(backupOnce(ctx, target, "edit"), undefined);

	// File recorded without backupPath (created by us) -> undefined
	const created = join(d, "created.md");
	writeFileSync(created, "ours", "utf-8");
	recordFile(ctx, created);
	assert.equal(backupOnce(ctx, created, "file"), undefined);
});

test("stampRendered / matchesStamp / isFreshRender handle // and # comments and shebangs", () => {
	const src = "template-v1 + /root";
	const tsStamped = stampRendered("const x = 1;\n", "//", src);
	assert.ok(tsStamped.startsWith("// agent-memory-template:"));
	assert.equal(matchesStamp(tsStamped), true);
	assert.equal(isFreshRender(tsStamped, src), true);
	assert.equal(isFreshRender(tsStamped, "template-v2 + /root"), false);
	assert.equal(matchesStamp(tsStamped.replace("const x = 1", "const x = 2")), false);

	const shStamped = stampRendered("#!/bin/sh\necho hi\n", "#", src);
	assert.ok(shStamped.startsWith("#!/bin/sh\n# agent-memory-template:"));
	assert.equal(matchesStamp(shStamped), true);
	assert.equal(isFreshRender(shStamped, src), true);
	assert.equal(matchesStamp("// no stamp here\n"), false);
});

test("backupIfEdited skips fresh files, backs up hand-edited files, and rotates keeping last 3", async () => {
	const d = tmp();
	const p = join(d, "plugin.ts");
	const ctx: Ctx = { root: d, record: { files: [{ path: p }], edits: [] }, lines: [] };

	writeFileSync(p, stampRendered("const a = 1;\n", "//", "s"), "utf-8");
	assert.equal(backupIfEdited(ctx, p), undefined);

	for (let i = 0; i < 5; i++) {
		await new Promise((r) => setTimeout(r, 2));
		writeFileSync(p, `// hand edit ${i}\n`, "utf-8");
		const b = backupIfEdited(ctx, p);
		assert.ok(b);
	}
	assert.equal(ctx.record.files[0].editBackups!.length, 3);
	const remainingBaks = readdirSync(d).filter((n) => n.startsWith("plugin.ts.bak-"));
	assert.equal(remainingBaks.length, 3);
});

test("strayMemoryPaths and strayPathsCheck flag paths outside marked blocks pointing outside root", () => {
	const d = tmp();
	const md = join(d, "CLAUDE.md");
	const root = join(d, ".agent-memory");
	const m = markers("agent-memory", "html");
	const set = [m];
	let text = [
		`Ignore inside root: ${root}/projects/p/memory`,
		"Stray legacy: ~/.claude/projects/p/memory",
		"Stray abs: /other/place/memory",
		"",
	].join("\n");
	text = upsertMarkedBlock(text, m, `Inside block: /ignored/outside/memory`);
	writeFileSync(md, text, "utf-8");

	const hits = strayMemoryPaths(md, root, set);
	assert.equal(hits.length, 2);
	assert.ok(hits[0].includes("~/.claude/projects/p/memory"));
	assert.ok(hits[1].includes("/other/place/memory"));

	// Ensure ~ expansion uses homedir() cleanly
	const underHomeRoot = join(homedir(), ".agent-memory");
	writeFileSync(md, "ok: ~/.agent-memory/projects/x/memory\n", "utf-8");
	assert.deepEqual(strayMemoryPaths(md, underHomeRoot, set), []);

	const okCheck = strayPathsCheck("paths", []);
	assert.deepEqual(okCheck, { name: "paths", ok: true, warn: undefined, detail: undefined });
	const warnCheck = strayPathsCheck("paths", hits);
	assert.equal(warnCheck.ok, true);
	assert.equal(warnCheck.warn, true);
	assert.match(warnCheck.detail ?? "", /point elsewhere/);
});

test("recordFile and recordEdit deduplicate entries and update existing metadata", () => {
	const ctx: Ctx = { root: "/r", record: { files: [], edits: [] }, lines: [] };
	recordFile(ctx, "/a");
	recordFile(ctx, "/a", "/a.bak");
	assert.deepEqual(ctx.record.files, [{ path: "/a", backupPath: "/a.bak" }]);

	recordEdit(ctx, "/b", "json");
	recordEdit(ctx, "/b", "json", "/b.bak");
	assert.deepEqual(ctx.record.edits, [{ path: "/b", kind: "json", backupPath: "/b.bak" }]);
});

test("withManifestRecord creates, updates, refuses corrupt, and persists partial progress on throw", () => {
	const root = tmp();

	// 1. Absent manifest -> creates and saves
	const r = withManifestRecord(root, "antigravity", (ctx) => {
		recordFile(ctx, "/x");
	});
	assert.deepEqual(r.lines, ["file: /x"]);
	assert.equal(loadManifest(root)!.harnesses.antigravity.files[0].path, "/x");

	// 2. Partial throw inside fn -> persists recorded items so remove can revert
	assert.throws(() => {
		withManifestRecord(root, "claude-code", (ctx) => {
			recordEdit(ctx, "/s.json", "json", "/s.json.bak");
			throw new Error("mid-install failure");
		});
	}, /mid-install failure/);
	assert.equal(loadManifest(root)!.harnesses["claude-code"].edits[0].path, "/s.json");

	// 3. Corrupt manifest -> refuses before fn runs
	saveManifest(root, loadManifest(root)!);
	writeFileSync(join(root, "install-manifest.json"), "{broken", "utf-8");
	assert.equal(loadManifestChecked(root).status, "corrupt");
	let ran = false;
	assert.throws(() => {
		withManifestRecord(root, "codex", () => { ran = true; });
	}, /corrupt/);
	assert.equal(ran, false);
});
