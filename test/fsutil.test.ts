import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, utimesSync, writeFileSync, mkdirSync, readdirSync, readFileSync, symlinkSync, lstatSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFileSync, withFileLock } from "../src/core/fsutil.ts";

function dir() {
	return mkdtempSync(join(tmpdir(), "am-fsutil-"));
}

test("withFileLock releases its lock file after fn returns", () => {
	const d = dir();
	const target = join(d, "x.md");
	assert.equal(withFileLock(target, () => 42), 42);
	assert.equal(existsSync(`${target}.lock`), false);
});

test("withFileLock releases its lock file even when fn throws", () => {
	const d = dir();
	const target = join(d, "x.md");
	assert.throws(() => withFileLock(target, () => { throw new Error("boom"); }), /boom/);
	assert.equal(existsSync(`${target}.lock`), false);
});

test("withFileLock reclaims a stale lock left by a crashed holder", () => {
	const d = dir();
	const target = join(d, "x.md");
	writeFileSync(`${target}.lock`, "");
	const old = new Date(Date.now() - 60_000);
	utimesSync(`${target}.lock`, old, old);
	assert.equal(withFileLock(target, () => "ran"), "ran");
	assert.equal(existsSync(`${target}.lock`), false);
});

test("atomicWriteFileSync writes through a symlink: the link stays, the real file gets the content", () => {
	const d = dir();
	const real = join(d, "real.json");
	const link = join(d, "link.json");
	writeFileSync(real, "old");
	symlinkSync(real, link);
	atomicWriteFileSync(link, "new");
	assert.equal(lstatSync(link).isSymbolicLink(), true, "symlink replaced by a regular file");
	assert.equal(readFileSync(real, "utf-8"), "new");
});

test("atomicWriteFileSync keeps the existing file mode (0600 stays 0600)", { skip: process.platform === "win32" }, () => {
	const d = dir();
	const p = join(d, "secret.json");
	writeFileSync(p, "a");
	chmodSync(p, 0o600);
	atomicWriteFileSync(p, "b");
	assert.equal(statSync(p).mode & 0o777, 0o600);
	assert.equal(readFileSync(p, "utf-8"), "b");
});

test("atomicWriteFileSync leaves no temp file when the rename fails", () => {
	const d = dir();
	const p = join(d, "is-a-dir");
	mkdirSync(p); // rename(file, directory) fails after the temp file exists
	assert.throws(() => atomicWriteFileSync(p, "x"));
	assert.deepEqual(readdirSync(d).filter((n) => n.includes(".tmp-")), []);
});
