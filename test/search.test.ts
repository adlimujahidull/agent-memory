import { deepStrictEqual, equal, ok } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { searchTopics } from "../src/core/search.ts";

test("searchTopics: multi-term AND, case-insensitive, capped, index files excluded", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-"));
	writeFileSync(join(dir, "tools.md"), "raise ulimit -n before the bundler runs\n", "utf-8");
	writeFileSync(join(dir, "MEMORY.md"), "- raise ulimit -n mention\n", "utf-8");
	writeFileSync(join(dir, "NOW.md"), "- raise ulimit -n digest\n", "utf-8");
	writeFileSync(join(dir, "backup-tools.md"), "raise ulimit -n before the bundler runs\n", "utf-8");
	const hits = searchTopics(dir, "raise ULIMIT bundler");
	equal(hits.length, 1);
	equal(hits[0].file, "tools.md");
	equal(searchTopics(dir, "raise bundler unlikely-token").length, 0);
	equal(searchTopics(dir, "raise ulimit bundler extra-term-nope").length, 0); // AND, not OR
});

test("searchTopics: matches multi-line sections and heading+body, rejects cross-section splits", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-sec-"));
	writeFileSync(
		join(dir, "notes.md"),
		[
			"---",
			"name: notes",
			"---",
			"",
			"Intro mentions postgres migration.",
			"",
			"# Bundler EMFILE",
			"",
			"First check open file limits.",
			"Then raise ulimit -n before running vite.",
			"",
			"## Docker Networking",
			"",
			"Use host.docker.internal for local services.",
		].join("\n"),
		"utf-8",
	);

	// Terms across heading ("Bundler") and body ("ulimit", "vite") match
	const headingBody = searchTopics(dir, "bundler ulimit vite");
	equal(headingBody.length, 1);
	equal(headingBody[0].file, "notes.md");
	equal(headingBody[0].heading, "Bundler EMFILE");
	equal(headingBody[0].line, "Then raise ulimit -n before running vite.");
	ok((headingBody[0].score ?? 0) > 0);

	// Top intro section before headings matches without heading
	const top = searchTopics(dir, "postgres migration");
	equal(top.length, 1);
	equal(top[0].heading, undefined);
	equal(top[0].line, "Intro mentions postgres migration.");

	// Terms in different sections must NOT match
	equal(searchTopics(dir, "bundler host.docker.internal").length, 0);
});

test("searchTopics: heading-only match falls back to heading line for snippet", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-hd-"));
	writeFileSync(join(dir, "a.md"), "## Webpack Cache Corruption\n\nSee build docs.\n", "utf-8");
	const hits = searchTopics(dir, "webpack corruption");
	equal(hits.length, 1);
	equal(hits[0].heading, "Webpack Cache Corruption");
	equal(hits[0].line, "## Webpack Cache Corruption");
});

test("searchTopics: ranks heading matches and higher term density above weaker hits, respects limit", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-rank-"));
	writeFileSync(
		join(dir, "a-weak.md"),
		"# Misc\n\ncache timeout occurred once.\n",
		"utf-8",
	);
	writeFileSync(
		join(dir, "b-dense.md"),
		"# Misc\n\ncache timeout: cache timeout retry on cache timeout.\n",
		"utf-8",
	);
	writeFileSync(
		join(dir, "c-heading.md"),
		"## Cache Timeout\n\nClear cache on timeout.\n",
		"utf-8",
	);

	const hits = searchTopics(dir, "cache timeout", { limit: 2 });
	equal(hits.length, 2);
	equal(hits[0].file, "c-heading.md");
	equal(hits[1].file, "b-dense.md");
	ok((hits[0].score ?? 0) > (hits[1].score ?? 0));
});

test("searchTopics: empty query, limit 0, and missing dir → [] (fail open)", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-empty-"));
	writeFileSync(join(dir, "tools.md"), "some content\n", "utf-8");
	deepStrictEqual(searchTopics(dir, "   "), []);
	deepStrictEqual(searchTopics(dir, "some", { limit: 0 }), []);
	deepStrictEqual(searchTopics(join(tmpdir(), "gone"), "x"), []);
});

test("searchTopics: ignores # comments inside fenced code blocks when splitting sections", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-fence-"));
	writeFileSync(
		join(dir, "docker.md"),
		[
			"## Docker Setup",
			"",
			"```sh",
			"# raise ulimit before starting",
			"ulimit -n 65536",
			"```",
			"",
			"Then run docker compose up.",
		].join("\n"),
		"utf-8",
	);
	const hits = searchTopics(dir, "docker compose ulimit");
	equal(hits.length, 1);
	equal(hits[0].heading, "Docker Setup");
});

test("searchTopics: ignores # headings inside ~~~ fenced blocks (including nested ``` fences)", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-tilde-"));
	writeFileSync(
		join(dir, "tilde.md"),
		[
			"## Tilde Fence Guide",
			"",
			"~~~markdown",
			"```sh",
			"# fake inner heading",
			"```",
			"# second fake heading",
			"ulimit -n 4096",
			"~~~",
			"",
			"Apply tilde config before restart.",
		].join("\n"),
		"utf-8",
	);
	const hits = searchTopics(dir, "tilde ulimit restart");
	equal(hits.length, 1);
	equal(hits[0].heading, "Tilde Fence Guide");
});

test("searchTopics: preserves deterministic tie-breaking order, handles special regex characters, and deduplicates query terms", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-edge-"));
	writeFileSync(
		join(dir, "a.md"),
		[
			"## First Section",
			"alpha beta",
			"",
			"## Second Section",
			"alpha beta",
		].join("\n"),
		"utf-8",
	);
	writeFileSync(
		join(dir, "regex.md"),
		"## Escaping\nCheck c++ foo.bar[0] (test) $HOME a*b? literals.\n",
		"utf-8",
	);

	// Equal-score sections keep deterministic order
	const tied = searchTopics(dir, "alpha beta");
	equal(tied.length, 2);
	equal(tied[0].score, tied[1].score);
	equal(tied[0].heading, "First Section");
	equal(tied[1].heading, "Second Section");

	// Duplicate query terms do not inflate score
	const deduped = searchTopics(dir, "alpha alpha beta");
	equal(deduped[0].score, tied[0].score);

	// Special regex metacharacters match literally without error
	const special = searchTopics(dir, "c++ foo.bar[0] (test) $HOME a*b?");
	equal(special.length, 1);
	equal(special[0].file, "regex.md");
	equal(special[0].heading, "Escaping");

	// Negative limit fails safe to []
	deepStrictEqual(searchTopics(dir, "alpha", { limit: -1 }), []);
});

test("searchTopics: rarer terms outrank common terms via IDF", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-idf-"));
	// Seed corpus where "deploy" is common across many sections, while "canary" is rare
	for (let i = 0; i < 8; i++) {
		writeFileSync(join(dir, `noise-${i}.md`), `# Noise ${i}\n\ndeploy service step ${i}.\n`, "utf-8");
	}
	writeFileSync(
		join(dir, "a-common-heavy.md"),
		"# Release\n\ndeploy deploy deploy canary.\n",
		"utf-8",
	);
	writeFileSync(
		join(dir, "b-rare-heavy.md"),
		"# Release\n\ncanary canary canary deploy.\n",
		"utf-8",
	);

	const hits = searchTopics(dir, "deploy canary");
	equal(hits.length, 2);
	equal(hits[0].file, "b-rare-heavy.md");
	equal(hits[1].file, "a-common-heavy.md");
	ok((hits[0].score ?? 0) > (hits[1].score ?? 0));
});

test("searchTopics: newer topic outranks equally-matching older topic via recency boost", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-recency-"));
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(
		join(dir, "a-old.md"),
		"---\nname: a-old\nmetadata:\n  modified: 2020-01-01\n---\n\n# Notes\n\nredis sentinel failover.\n",
		"utf-8",
	);
	writeFileSync(
		join(dir, "b-new.md"),
		`---\nname: b-new\nmetadata:\n  modified: ${today}\n---\n\n# Notes\n\nredis sentinel failover.\n`,
		"utf-8",
	);

	const hits = searchTopics(dir, "redis sentinel failover");
	equal(hits.length, 2);
	equal(hits[0].file, "b-new.md");
	equal(hits[1].file, "a-old.md");
	ok((hits[0].score ?? 0) > (hits[1].score ?? 0));
});

test("searchTopics: skips expired and superseded topics", () => {
	const dir = mkdtempSync(join(tmpdir(), "am-search-inactive-"));
	writeFileSync(
		join(dir, "expired.md"),
		"---\nname: expired\nmetadata:\n  modified: 2020-01-01\n  valid_until: 2020-01-01\n---\n\n# Legacy\n\nquantum flux capacitor.\n",
		"utf-8",
	);
	writeFileSync(
		join(dir, "old.md"),
		"---\nname: old\nmetadata:\n  modified: 2025-01-01\n---\n\n# Old\n\nquantum flux capacitor.\n",
		"utf-8",
	);
	writeFileSync(
		join(dir, "current.md"),
		"---\nname: current\nmetadata:\n  modified: 2026-01-01\n  supersedes: old.md\n---\n\n# Current\n\nquantum flux capacitor.\n",
		"utf-8",
	);

	const hits = searchTopics(dir, "quantum flux capacitor");
	equal(hits.length, 1);
	equal(hits[0].file, "current.md");
});
