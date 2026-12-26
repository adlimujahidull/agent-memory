import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { canonicalProjectDir, createPathResolver } from "../src/core/paths.ts";
import { searchTopics } from "../src/core/search.ts";
import { createMcpCache } from "../src/mcp/cache.ts";

function makeTempDir(prefix = "hm-cache-"): string {
	return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

function topicMd(opts: {
	name: string;
	description?: string;
	type?: string;
	modified?: string;
	validUntil?: string;
	supersedes?: string;
	body: string;
}): string {
	const fm: string[] = [
		"---",
		`name: ${opts.name}`,
	];
	if (opts.description) fm.push(`description: "${opts.description}"`);
	if (opts.type) fm.push("tags:", `  - type/${opts.type}`);
	fm.push("metadata:", "  node_type: memory");
	if (opts.type) fm.push(`  type: ${opts.type}`);
	if (opts.modified) fm.push(`  modified: ${opts.modified}`);
	if (opts.validUntil) fm.push(`  valid_until: ${opts.validUntil}`);
	if (opts.supersedes) fm.push(`  supersedes: ${opts.supersedes}`);
	fm.push("---", "", opts.body);
	return fm.join("\n");
}

test("getSnapshot caches entries by (mtimeMs, size), skips backups, and returns null for missing dir", () => {
	const dir = makeTempDir();
	writeFileSync(join(dir, "MEMORY.md"), "# Memory Index\n- [Alpha](alpha.md) — test\n");
	writeFileSync(join(dir, "NOW.md"), topicMd({ name: "NOW", description: "Current status", type: "project", modified: "2026-12-20", body: "# NOW\nAll green.\n" }));
	writeFileSync(join(dir, "alpha.md"), topicMd({ name: "alpha", description: "Postgres connection tips", type: "reference", modified: "2026-12-20", body: "# Postgres Pool\nUse max 20 connections.\n\n## Timeouts\nSet idleTimeoutMillis to 30000.\n" }));
	writeFileSync(join(dir, "backup-old.md"), "# ignored backup\n");
	writeFileSync(join(dir, "notes.txt"), "ignored non-md\n");

	const cache = createMcpCache();
	assert.equal(cache.getSnapshot(join(dir, "does-not-exist"), "2026-12-26"), null);

	const snap1 = cache.getSnapshot(dir, "2026-12-26");
	assert.ok(snap1);
	assert.equal(snap1.files.size, 3);
	assert.equal(snap1.files.has("backup-old.md"), false);
	assert.equal(snap1.files.has("notes.txt"), false);

	const alpha = snap1.files.get("alpha.md");
	assert.ok(alpha);
	assert.equal(alpha.type, "reference");
	assert.equal(alpha.modified, "2026-12-20");
	assert.equal(alpha.description, "Postgres connection tips");
	assert.ok(alpha.sections.length >= 2);
	assert.equal(snap1.files.get("MEMORY.md")?.sections.length, 0);
	assert.equal(snap1.files.get("NOW.md")?.sections.length, 0);

	// Cache hit returns identical snapshot & file entry references
	const snap2 = cache.getSnapshot(dir, "2026-12-26");
	assert.strictEqual(snap2, snap1);
	assert.strictEqual(snap2?.files.get("alpha.md"), alpha);

	// Invalidate forces re-snapshot
	cache.invalidate(dir);
	const snap3 = cache.getSnapshot(dir, "2026-12-26");
	assert.ok(snap3);
	assert.notStrictEqual(snap3, snap1);
});

test("detects external file edits and file deletions while keeping untouched entries cached", () => {
	const dir = makeTempDir();
	const today = "2026-12-26";
	writeFileSync(join(dir, "stable.md"), topicMd({ name: "stable", type: "reference", modified: today, body: "# Stable\nKeep this unchanged.\n" }));
	writeFileSync(join(dir, "mutable.md"), topicMd({ name: "mutable", type: "reference", modified: today, body: "# Mutable\nOriginal redis retry policy.\n" }));
	writeFileSync(join(dir, "ephemeral.md"), topicMd({ name: "ephemeral", type: "reference", modified: today, body: "# Ephemeral\nTemporary canary token.\n" }));

	const cache = createMcpCache();
	const snap1 = cache.getSnapshot(dir, today)!;
	const stableRef = snap1.files.get("stable.md")!;

	// Verify initial search hits
	assert.equal(cache.search([{ dir, scope: "project" }], "redis retry", { today }).length, 1);
	assert.equal(cache.search([{ dir, scope: "project" }], "canary token", { today }).length, 1);

	// Externally edit mutable.md (change content + bump mtime to be filesystem-resolution independent)
	const mutPath = join(dir, "mutable.md");
	writeFileSync(mutPath, topicMd({ name: "mutable", type: "reference", modified: today, body: "# Mutable\nUpdated kafka backoff policy with jitter.\n" }));
	const future = new Date(Date.now() + 5_000);
	utimesSync(mutPath, future, future);

	// Externally delete ephemeral.md
	unlinkSync(join(dir, "ephemeral.md"));

	const snap2 = cache.getSnapshot(dir, today)!;
	assert.notStrictEqual(snap2, snap1);
	// Untouched file kept its cached entry object
	assert.strictEqual(snap2.files.get("stable.md"), stableRef);
	// Deleted file was pruned
	assert.equal(snap2.files.has("ephemeral.md"), false);

	// Search reflects edits & deletions immediately
	assert.equal(cache.search([{ dir, scope: "project" }], "redis retry", { today }).length, 0);
	assert.equal(cache.search([{ dir, scope: "project" }], "kafka backoff", { today }).length, 1);
	assert.equal(cache.search([{ dir, scope: "project" }], "canary token", { today }).length, 0);
});

test("search matches src/core/search.ts scoring semantics, supports includeInactive and multi-scope", () => {
	const projDir = makeTempDir("hm-cache-proj-");
	const globDir = makeTempDir("hm-cache-glob-");
	const today = new Date().toISOString().slice(0, 10);

	writeFileSync(join(projDir, "db.md"), topicMd({
		name: "db",
		type: "reference",
		modified: today,
		body: "# Postgres Timeout\nSet postgres pool timeout to 5000ms.\n\n## Migrations\nRun migrations before deploy.\n",
	}));
	writeFileSync(join(projDir, "old-db.md"), topicMd({
		name: "old-db",
		type: "reference",
		modified: "2025-01-01",
		validUntil: "2025-06-01",
		body: "# Legacy Postgres Timeout\nOld postgres timeout was 1000ms.\n",
	}));
	writeFileSync(join(projDir, "v1.md"), topicMd({
		name: "v1",
		type: "reference",
		modified: today,
		body: "# Auth Token\nUse legacy auth token header.\n",
	}));
	writeFileSync(join(projDir, "v2.md"), topicMd({
		name: "v2",
		type: "reference",
		modified: today,
		supersedes: "v1.md",
		body: "# Auth Token\nUse bearer auth token header.\n",
	}));
	writeFileSync(join(globDir, "prefs.md"), topicMd({
		name: "prefs",
		type: "user",
		modified: today,
		body: "# Postgres Conventions\nPrefer postgres timeout under 10s.\n",
	}));

	const cache = createMcpCache();

	// Parity with searchTopics on single project dir
	const coreHits = searchTopics(projDir, "postgres timeout");
	const cachedHits = cache.search([{ dir: projDir, scope: "project" }], "postgres timeout", { today });
	assert.equal(cachedHits.length, coreHits.length);
	assert.equal(cachedHits[0].file, coreHits[0].file);
	assert.equal(cachedHits[0].heading, coreHits[0].heading);
	assert.equal(cachedHits[0].line, coreHits[0].line);
	assert.ok(Math.abs(cachedHits[0].score - (coreHits[0].score ?? 0)) < 1e-9);
	assert.equal(cachedHits[0].scope, "project");

	// Expired topic excluded by default, included with includeInactive: true
	const withInactive = cache.search([{ dir: projDir, scope: "project" }], "postgres timeout", {
		today,
		includeInactive: true,
	});
	assert.ok(withInactive.some((h) => h.file === "old-db.md"));
	assert.equal(cachedHits.some((h) => h.file === "old-db.md"), false);

	// Superseded topic excluded by default, included with includeInactive: true
	const activeAuth = cache.search([{ dir: projDir, scope: "project" }], "auth token", { today });
	assert.deepEqual(activeAuth.map((h) => h.file), ["v2.md"]);
	const allAuth = cache.search([{ dir: projDir, scope: "project" }], "auth token", {
		today,
		includeInactive: true,
	});
	assert.ok(allAuth.some((h) => h.file === "v1.md"));
	assert.ok(allAuth.some((h) => h.file === "v2.md"));

	// Multi-scope search returns both project and global hits tagged with scope
	const multi = cache.search(
		[{ dir: projDir, scope: "project" }, { dir: globDir, scope: "global" }],
		"postgres timeout",
		{ today },
	);
	assert.ok(multi.some((h) => h.scope === "project" && h.file === "db.md"));
	assert.ok(multi.some((h) => h.scope === "global" && h.file === "prefs.md"));
});

test("listRich reports active, stale, expired, and superseded statuses accurately", () => {
	const dir = makeTempDir();
	const today = "2026-12-26";

	writeFileSync(join(dir, "MEMORY.md"), "# Memory Index\n");
	writeFileSync(join(dir, "NOW.md"), topicMd({
		name: "NOW",
		description: "Stale digest",
		type: "project",
		modified: "2026-12-10", // 16d > 7d threshold
		body: "# NOW\n",
	}));
	writeFileSync(join(dir, "active-ref.md"), topicMd({
		name: "active-ref",
		description: "Fresh reference doc",
		type: "reference",
		modified: "2026-12-06", // 20d <= 30d
		body: "# Active\n",
	}));
	writeFileSync(join(dir, "stale-proj.md"), topicMd({
		name: "stale-proj",
		description: "Old project note",
		type: "project",
		modified: "2026-12-01", // 25d > 14d
		body: "# Stale Proj\n",
	}));
	writeFileSync(join(dir, "expired-note.md"), topicMd({
		name: "expired-note",
		description: "Past valid_until",
		type: "reference",
		modified: "2026-12-20",
		validUntil: "2026-12-25",
		body: "# Expired\n",
	}));
	writeFileSync(join(dir, "old-rule.md"), topicMd({
		name: "old-rule",
		description: "Replaced rule",
		type: "feedback",
		modified: "2026-12-20",
		body: "# Old\n",
	}));
	writeFileSync(join(dir, "new-rule.md"), topicMd({
		name: "new-rule",
		description: "Current rule",
		type: "feedback",
		modified: "2026-12-25",
		supersedes: "old-rule.md",
		body: "# New\n",
	}));

	const cache = createMcpCache();
	const list = cache.listRich(dir, today);
	const byName = new Map(list.map((e) => [e.name, e]));

	assert.equal(byName.get("MEMORY.md")?.status, "active");
	assert.equal(byName.get("NOW.md")?.status, "stale");
	assert.match(byName.get("NOW.md")?.statusDetail ?? "", /threshold 7/);

	assert.equal(byName.get("active-ref.md")?.status, "active");
	assert.equal(byName.get("active-ref.md")?.description, "Fresh reference doc");
	assert.equal(byName.get("active-ref.md")?.statusDetail, undefined);

	assert.equal(byName.get("stale-proj.md")?.status, "stale");
	assert.match(byName.get("stale-proj.md")?.statusDetail ?? "", /threshold 14/);

	assert.equal(byName.get("expired-note.md")?.status, "expired");
	assert.match(byName.get("expired-note.md")?.statusDetail ?? "", /expired/);

	assert.equal(byName.get("old-rule.md")?.status, "superseded");
	assert.equal(byName.get("old-rule.md")?.statusDetail, "superseded by new-rule.md");

	assert.equal(byName.get("new-rule.md")?.status, "active");
});

test("micro-benchmark: cached canonicalProjectDir and cache.search over 40 topics run in sub-millisecond average time", () => {
	// Setup synthetic git repo + deep subdir
	const repoBase = makeTempDir("hm-bench-repo-");
	mkdirSync(join(repoBase, ".git"), { recursive: true });
	const deepSub = join(repoBase, "packages", "engine", "src", "core");
	mkdirSync(deepSub, { recursive: true });

	// Setup memory dir with 40 topic files
	const memDir = makeTempDir("hm-bench-mem-");
	const today = "2026-12-26";
	for (let i = 0; i < 40; i++) {
		const extra = i % 5 === 0
			? "## Connection Pool\nPostgres pool timeout tuning: set idleTimeoutMillis and connectionTimeoutMillis.\n"
			: "## General Notes\nStandard module lifecycle and build pipeline conventions.\n";
		writeFileSync(
			join(memDir, `topic-${String(i).padStart(2, "0")}.md`),
			topicMd({
				name: `topic-${i}`,
				description: `Topic number ${i} notes`,
				type: i % 2 === 0 ? "reference" : "project",
				modified: today,
				body: `# Topic ${i}\nOverview for service ${i} deployment and observability.\n\n${extra}\n## Troubleshooting\nCheck logs, metrics, and retry budgets for worker ${i}.\n`,
			}),
		);
	}

	const resolver = createPathResolver(60_000);
	const cache = createMcpCache();

	// Warm up both caches
	assert.equal(resolver.canonicalProjectDir(deepSub), repoBase);
	assert.equal(canonicalProjectDir(deepSub), repoBase);
	const warmHits = cache.search([{ dir: memDir, scope: "project" }], "postgres pool timeout", { today });
	assert.ok(warmHits.length > 0);

	const iterations = 200;

	const t0 = performance.now();
	for (let i = 0; i < iterations; i++) {
		resolver.canonicalProjectDir(deepSub);
	}
	const avgCachedPathMs = (performance.now() - t0) / iterations;

	const t1 = performance.now();
	for (let i = 0; i < iterations; i++) {
		canonicalProjectDir(deepSub);
	}
	const avgPureJsPathMs = (performance.now() - t1) / iterations;

	const t2 = performance.now();
	for (let i = 0; i < iterations; i++) {
		cache.search([{ dir: memDir, scope: "project" }], "postgres pool timeout", { today });
	}
	const avgSearchMs = (performance.now() - t2) / iterations;

	const t3 = performance.now();
	for (let i = 0; i < 20; i++) {
		searchTopics(memDir, "postgres pool timeout");
	}
	const avgUncachedSearchMs = (performance.now() - t3) / 20;

	const searchCeilingMs = process.platform === "win32" ? 5 : 1;

	assert.ok(
		avgCachedPathMs < 1,
		`expected cached canonicalProjectDir avg < 1ms, got ${avgCachedPathMs.toFixed(4)}ms`,
	);
	assert.ok(
		avgPureJsPathMs < 1,
		`expected pure-JS canonicalProjectDir avg < 1ms, got ${avgPureJsPathMs.toFixed(4)}ms`,
	);
	assert.ok(
		avgSearchMs < searchCeilingMs,
		`expected cached search over 40 topics avg < ${searchCeilingMs}ms, got ${avgSearchMs.toFixed(4)}ms`,
	);
	assert.ok(
		avgSearchMs < avgUncachedSearchMs,
		`expected cached search (${avgSearchMs.toFixed(4)}ms) to beat uncached (${avgUncachedSearchMs.toFixed(4)}ms)`,
	);
});
