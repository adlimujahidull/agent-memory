import { test } from "node:test";
import assert from "node:assert/strict";
import { fromAntigravityPostToolUse, fromAntigravityStop, fromAntigravitySuccess, fromClaudePostToolUse, fromClaudeSessionEnd } from "../src/core/payloads.ts";

// Fixture mirrors the Claude Code PostToolUse hook payload shape: snake_case
// envelope (session_id, hook_event_name), camelCase tool_response. Headless
// probe was impossible (project/--settings hooks never register in `claude -p`
// — see task-9-report), so the mapping defensively accepts BOTH `exitCode`
// and `exit_code`; this fixture uses the camelCase candidate.
const CC_PAYLOAD = {
	session_id: "ccs1",
	cwd: "/proj",
	hook_event_name: "PostToolUse",
	tool_name: "Bash",
	tool_input: { command: "npm test" },
	tool_response: { stdout: "", stderr: "FAIL a\nAssertionError", exitCode: 1 },
};

test("fromClaudePostToolUse maps a failing bash call to a FailureEvent", () => {
	const ev = fromClaudePostToolUse(CC_PAYLOAD)!;
	assert.equal(ev.exitCode, 1);
	assert.equal(ev.command, "npm test");
	assert.equal(ev.isError, true);
	assert.match(ev.outputTail, /AssertionError/);
	assert.equal(ev.harness, "claude-code");
	assert.equal(ev.sessionId, "ccs1");
	assert.equal(ev.tool, "bash");
	assert.equal(ev.cwd, "/proj");
});

test("fromClaudePostToolUse returns null for success and for non-bash tools", () => {
	assert.equal(fromClaudePostToolUse({ ...CC_PAYLOAD, tool_response: { stdout: "ok", stderr: "", exitCode: 0 } }), null);
	assert.equal(fromClaudePostToolUse({ ...CC_PAYLOAD, tool_name: "Read", tool_response: {} }), null);
});

test("fromClaudePostToolUse accepts snake_case exit_code and interrupted tool responses", () => {
	const snake = fromClaudePostToolUse({ ...CC_PAYLOAD, tool_response: { stdout: "boom", stderr: "", exit_code: 2 } })!;
	assert.equal(snake.exitCode, 2);
	const interrupted = fromClaudePostToolUse({ ...CC_PAYLOAD, tool_response: { stdout: "x", stderr: "", exitCode: 0, interrupted: true } })!;
	assert.equal(interrupted.exitCode, 0);
});

test("fromClaudePostToolUse is fail-open on junk shapes", () => {
	assert.equal(fromClaudePostToolUse(null), null);
	assert.equal(fromClaudePostToolUse(42), null);
	// no response info at all → not failure-shaped (exitCode undefined, not interrupted)
	assert.equal(fromClaudePostToolUse({ tool_name: "Bash" }), null);
});

test("fromClaudeSessionEnd maps id/cwd/reason", () => {
	const h = fromClaudeSessionEnd({ session_id: "ccs1", cwd: "/proj", reason: "exit" })!;
	assert.deepEqual(h, { harness: "claude-code", sessionId: "ccs1", cwd: "/proj", reason: "exit" });
});

test("fromClaudeSessionEnd returns null without a session_id and fills missing fields", () => {
	assert.equal(fromClaudeSessionEnd({}), null);
	assert.equal(fromClaudeSessionEnd(null), null);
	assert.deepEqual(fromClaudeSessionEnd({ session_id: "s" }), { harness: "claude-code", sessionId: "s", cwd: "", reason: "" });
});

const AGY_PAYLOAD = {
	conversationId: "ag1",
	cwd: "/proj",
	workspacePaths: ["/proj"],
	hookEventName: "PostToolUse",
	toolCall: {
		id: "toolu_01",
		name: "run_command",
		args: { CommandLine: "npm test" },
	},
	error: "exit status 1",
};

test("fromAntigravityPostToolUse maps failing run_command to FailureEvent and extracts exitCode", () => {
	const ev = fromAntigravityPostToolUse(AGY_PAYLOAD)!;
	assert.equal(ev.harness, "antigravity");
	assert.equal(ev.sessionId, "ag1");
	assert.equal(ev.tool, "run_command");
	assert.equal(ev.command, "npm test");
	assert.equal(ev.isError, true);
	assert.equal(ev.exitCode, 1);
	assert.match(ev.outputTail, /exit status 1/);
	assert.equal(ev.cwd, "/proj");
});

test("fromAntigravityPostToolUse falls back to workspacePaths[0] when cwd is omitted", () => {
	const ev = fromAntigravityPostToolUse({ ...AGY_PAYLOAD, cwd: undefined, workspacePaths: ["/ws"] })!;
	assert.equal(ev.cwd, "/ws");
});

test("fromAntigravityPostToolUse returns null for success and non-run_command tools", () => {
	assert.equal(fromAntigravityPostToolUse({ ...AGY_PAYLOAD, error: undefined }), null);
	assert.equal(fromAntigravityPostToolUse({ ...AGY_PAYLOAD, error: "" }), null);
	assert.equal(fromAntigravityPostToolUse({ ...AGY_PAYLOAD, toolCall: { name: "read_file", args: {} } }), null);
	assert.equal(fromAntigravityPostToolUse(null), null);
});

test("fromAntigravityStop maps conversationId/cwd/terminationReason", () => {
	const h = fromAntigravityStop({ conversationId: "ag1", cwd: "/proj", terminationReason: "NO_TOOL_CALL" })!;
	assert.deepEqual(h, { harness: "antigravity", sessionId: "ag1", cwd: "/proj", reason: "NO_TOOL_CALL" });
	assert.equal(fromAntigravityStop({}), null);
	assert.equal(fromAntigravityStop(null), null);
});

test("fromAntigravitySuccess maps succeeding run_command when error is absent and exitCode is 0 or omitted", () => {
	const s1 = fromAntigravitySuccess({
		conversationId: "ag1",
		cwd: "/proj",
		toolCall: { id: "t1", name: "run_command", args: { CommandLine: "npm test" } },
	})!;
	assert.equal(s1.harness, "antigravity");
	assert.equal(s1.sessionId, "ag1");
	assert.equal(s1.command, "npm test");
	assert.equal(s1.cwd, "/proj");
	assert.ok(s1.ts);

	const s2 = fromAntigravitySuccess({
		workspacePaths: ["/ws"],
		toolCall: { name: "run_command", args: { CommandLine: "cargo check" } },
		toolResponse: { exitCode: 0 },
		error: "   ",
	})!;
	assert.equal(s2.sessionId, "unknown");
	assert.equal(s2.cwd, "/ws");
	assert.equal(s2.command, "cargo check");
});

test("fromAntigravitySuccess returns null for failures, non-run_command, missing CommandLine, and junk", () => {
	assert.equal(fromAntigravitySuccess(AGY_PAYLOAD), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolResponse: { exitCode: 2 } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, tool_response: { exit_code: 1 } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, exitCode: 1 }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolCall: { name: "read_file", args: { CommandLine: "x" } } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolCall: { name: "run_command", args: {} } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolCall: { name: "run_command", args: { CommandLine: "  " } } }), null);
	assert.equal(fromAntigravitySuccess(null), null);
});

test("empty string session_id / conversationId defaults to 'unknown' consistently", () => {
	const cc = fromClaudePostToolUse({ ...CC_PAYLOAD, session_id: "" })!;
	assert.equal(cc.sessionId, "unknown");
	const agFail = fromAntigravityPostToolUse({ ...AGY_PAYLOAD, conversationId: "" })!;
	assert.equal(agFail.sessionId, "unknown");
	const agOk = fromAntigravitySuccess({
		conversationId: "",
		cwd: "/proj",
		toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
	})!;
	assert.equal(agOk.sessionId, "unknown");
});
