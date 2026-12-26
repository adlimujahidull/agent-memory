import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { nodeBin } from "../src/core/nodebin.ts";

function withPath<T>(path: string, fn: () => T): T {
	const prev = process.env.PATH;
	process.env.PATH = path;
	try {
		return fn();
	} finally {
		process.env.PATH = prev;
	}
}

const NODE_NAME = process.platform === "win32" ? "node.exe" : "node";

test("nodeBin prefers a PATH entry that resolves to the running node (survives version-dir removal)", () => {
	const dir = mkdtempSync(join(tmpdir(), "hm-nodebin-"));
	symlinkSync(process.execPath, join(dir, NODE_NAME));
	assert.equal(withPath(dir + delimiter + "/usr/bin", nodeBin), join(dir, NODE_NAME));
});

test("nodeBin falls back to process.execPath when no PATH entry matches", () => {
	const empty = mkdtempSync(join(tmpdir(), "hm-nodebin-"));
	const other = mkdtempSync(join(tmpdir(), "hm-nodebin-"));
	writeFileSync(join(other, NODE_NAME), "#!/bin/sh\n", { mode: 0o755 }); // a different "node"
	assert.equal(withPath([empty, other].join(delimiter), nodeBin), process.execPath);
});

test("nodeBin ignores relative PATH entries", () => {
	assert.equal(withPath("." + delimiter + "bin", nodeBin), process.execPath);
});

test("doctor flags a Claude Code hook whose baked node binary no longer exists", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-nodebin-doc-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const root = join(home, ".agent-memory");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
	assert.equal(spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" }).status, 0);
	const settings = join(home, ".claude", "settings.json");
	// simulate `brew upgrade node` deleting the versioned binary the hook points at
	const baked = JSON.stringify(nodeBin()).slice(1, -1);
	const text = readFileSync(settings, "utf-8");
	assert.ok(text.includes(baked), "precondition: settings.json bakes nodeBin()");
	writeFileSync(settings, text.replaceAll(baked, "/gone/v1/bin/node"));
	const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf-8" });
	const groups = JSON.parse(r.stdout).checks as { harness: string; checks: { name: string; ok: boolean; detail?: string }[] }[];
	const hook = groups.find((g) => g.harness === "claude-code")!.checks.find((c) => c.name === "settings-hook")!;
	assert.equal(hook.ok, false);
	assert.match(hook.detail ?? "", /node binary.*re-run init/);
});
