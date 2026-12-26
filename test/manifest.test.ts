import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest, loadManifestChecked, saveManifest, manifestPath } from "../src/core/manifest.ts";

test("loadManifest returns null when absent", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-"));
  assert.equal(loadManifest(root), null);
});

test("save/load round-trips the manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-"));
  const m = { version: 1 as const, installedAt: "2026-09-18T00:00:00Z", migrations: [], harnesses: { codex: { files: [], edits: [{ path: "/x/config.toml", kind: "marked-block" as const, backupPath: "/x/config.toml.bak-1" }] } } };
  saveManifest(root, m);
  assert.equal(loadManifest(root)!.harnesses.codex.edits[0].path, "/x/config.toml");
  assert.equal(manifestPath(root), join(root, "install-manifest.json"));
});

test("saveManifest writes atomically — no leftover .tmp sibling, complete content", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-"));
  const m = { version: 1 as const, installedAt: "2026-09-18T00:00:00Z", migrations: [], harnesses: {} };
  for (let i = 0; i < 5; i++) saveManifest(root, m);
  // the temp sibling is renamed away — never left behind for a reader to find
  assert.deepEqual(readdirSync(root), ["install-manifest.json"]);
  assert.equal(loadManifest(root)!.version, 1);
});

test("loadManifestChecked distinguishes absent, ok, and corrupt manifests", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-mchk-"));
  assert.deepEqual(loadManifestChecked(root), { status: "absent" });
  const m = { version: 1 as const, installedAt: "2026-09-18T00:00:00Z", migrations: [], harnesses: {} };
  saveManifest(root, m);
  const ok = loadManifestChecked(root);
  assert.equal(ok.status, "ok");
  writeFileSync(manifestPath(root), "{bad json", "utf-8");
  assert.deepEqual(loadManifestChecked(root), { status: "corrupt" });
});
