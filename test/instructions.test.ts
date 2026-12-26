import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { instructionText } from "../src/core/instructions.ts";
import { nodeBin } from "../src/core/nodebin.ts";

const policyText = async () => instructionText();
const ok = assert.ok;

test("instruction text contains home rule, workflow, hygiene, doctor", () => {
	const t = instructionText("/mem-root");
	assert.ok(t.includes("Session start"));
	assert.ok(t.includes("Session end"));
	assert.ok(t.includes("Rewrite-not-append"));
	assert.ok(t.includes("metadata.modified"));
	assert.ok(t.includes("MEMORY.md"));
	assert.ok(t.includes("cli.js")); // doctor command references the installed CLI
	assert.ok(!t.includes("TODO"));
});

test("generic form renders the parameterized template (no concrete root)", () => {
	const t = instructionText();
	assert.ok(t.includes("replace(/[^a-zA-Z0-9]/g")); // the slug formula
	assert.ok(t.includes("AGENT_MEMORY_HOME"));
	assert.ok(t.includes("~/.agent-memory/projects/<slug>/memory"));
	assert.ok(t.includes("/private/tmp")); // the /tmp vs /private/tmp gotcha
	assert.ok(!t.includes("/projects/-")); // no concrete project slug
	assert.ok(t.includes("cli.js"));
	assert.ok(t.includes("<homeRoot>")); // doctor placeholder matches <homeRoot> convention
	assert.ok(t.includes("<homeRoot>/global/memory")); // cross-project global memory tier
	assert.ok(t.includes("type/user"));
	assert.ok(t.includes("type/feedback"));
	assert.ok(t.includes("node <homeRoot>")); // canonical template keeps the literal node
});

test("MEMORY_POLICY documents source: frontmatter on promotion", async () => {
	const policy = await policyText();
	ok(policy.includes("source:"));
	ok(policy.includes("promotion"));
});

test("concrete-root form bakes the resolved home root into the Memory home section and the audit command", () => {
	const root = "/custom/mem-root";
	const t = instructionText(root);
	// the Memory home section states the concrete root...
	assert.ok(t.includes(root), "Memory home section does not bake the concrete root");
	assert.ok(t.includes(`home = \`${root}/projects/<slug>/memory\``), "home rule not baked with the concrete root");
	assert.ok(t.includes(`${root}/global/memory`), "global memory path not baked with the concrete root");
	// ...and the audit command bakes BOTH the root and the node binary
	assert.ok(t.includes(`"${nodeBin()}" "${join(root, "bin", "cli.js")}" audit`), "audit command not baked with root + node binary");
	assert.ok(!t.includes("~/.agent-memory/projects"), "generic home path still present in the baked form");
	// the session-end signal is phrased for every harness
	assert.ok(t.includes("Session end (before you write your final answer to the user)"));
});
