/**
 * Memory-loop capture for pi (spec §7): in-process, fail open, no subprocess.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFailure, currentBranch, markResolved } from "../core/scratchpad.ts";
import { consolidateLessons } from "../core/distill.ts";
import { writeHandoff } from "../core/handoff.ts";
import { findRecallAcross, renderRecall } from "../core/recall.ts";
import { normalizeSignature, redact } from "../core/classify.ts";
import { existingGlobalMemoryHome } from "../core/paths.ts";
import { debugTrace } from "../core/debug.ts";

function textOf(content: Array<{ type: string; text?: string }> | undefined): string {
	return (content ?? []).map((c) => c.text ?? "").join("\n");
}

export function registerCapture(
	pi: ExtensionAPI,
	getMemoryDir: () => string | null,
	getGlobalDir: () => string | null = existingGlobalMemoryHome,
): void {
	pi.on("tool_result", async (event: any, ctx: ExtensionContext) => {
		const memoryDir = getMemoryDir();
		const globalDir = getGlobalDir();
		if (!memoryDir && !globalDir) return;
		try {
			const sc = event.structuredContent as { exit_code?: number; output?: string } | undefined;
			const exitCode = typeof sc?.exit_code === "number" ? sc.exit_code : undefined;
			const command = typeof event.input?.command === "string" ? event.input.command : undefined;
			const sessionId = ctx.sessionManager.getSessionId();
			if (!event.isError && (exitCode ?? 0) === 0) {
				const resolved = memoryDir && command ? markResolved(memoryDir, sessionId, command, new Date().toISOString()) : false;
				debugTrace("pi:tool_result", {
					harness: "pi",
					cwd: ctx.cwd,
					mapped: { tool: String(event.toolName ?? "unknown"), command, exitCode: exitCode ?? 0, resolved },
					note: resolved ? "resolved open failure" : "success (no matching open failure)",
				});
				return;
			}
			const outputTail = (typeof sc?.output === "string" && sc.output ? sc.output : textOf(event.content)).slice(-4096);
			const res = memoryDir
				? appendFailure(memoryDir, {
						harness: "pi",
						sessionId,
						tool: String(event.toolName ?? "unknown"),
						command,
						isError: event.isError === true,
						exitCode,
						outputTail,
						cwd: ctx.cwd,
						branch: currentBranch(ctx.cwd),
						ts: new Date().toISOString(),
					})
				: { appended: false, reason: "no-project-home" };
			// hasUI !== true → headless pi: nothing to notify into.
			const dirs = [memoryDir, globalDir].filter((d): d is string => Boolean(d));
			let recalled = false;
			if ((res.appended || (!memoryDir && Boolean(globalDir))) && ctx.hasUI && typeof ctx.ui?.notify === "function" && dirs.length > 0) {
				// REDACT FIRST: the stored scratchpad signature is normalize(redact(tail)) —
				// the recall lookup must use the identical string or hits are missed.
				const msg = renderRecall(findRecallAcross(dirs, normalizeSignature(redact(outputTail))));
				if (msg) {
					recalled = true;
					ctx.ui.notify(msg, "info");
				}
			}
			debugTrace("pi:tool_result", {
				harness: "pi",
				cwd: ctx.cwd,
				mapped: { tool: String(event.toolName ?? "unknown"), command, isError: event.isError === true, exitCode, outputTail },
				note: res.appended
					? (recalled ? "appended failure + notified recall" : "appended failure")
					: `${res.reason ?? "skipped"}${recalled ? " + notified global recall" : ""}`,
			});
		} catch (err) {
			debugTrace("pi:tool_result", { harness: "pi", cwd: ctx.cwd, note: `error: ${(err as Error)?.message ?? "unknown"}` });
		}
	});
}

// Fires on ALL session_shutdown reasons: every shutdown ends THIS session, so
// the handoff must be written regardless of why the session ended.
export function registerHandoff(pi: ExtensionAPI, getMemoryDir: () => string | null): void {
	pi.on("session_shutdown", async (event: any, ctx: ExtensionContext) => {
		const memoryDir = getMemoryDir();
		if (!memoryDir) return;
		try {
			const file = writeHandoff(memoryDir, {
				harness: "pi",
				sessionId: ctx.sessionManager.getSessionId(),
				cwd: ctx.cwd,
				reason: String(event?.reason ?? ""),
			});
			let consolidated = 0;
			if (file) {
				try { consolidated = consolidateLessons(memoryDir, { respectEnv: true }).added.length; } catch { /* fail open */ }
			}
			debugTrace("pi:session_shutdown", {
				harness: "pi",
				cwd: ctx.cwd,
				note: file
					? `wrote ${file}${consolidated > 0 ? ` (+${consolidated} consolidated)` : ""}`
					: "no failures to hand off",
			});
		} catch (err) {
			debugTrace("pi:session_shutdown", { harness: "pi", cwd: ctx.cwd, note: `error: ${(err as Error)?.message ?? "unknown"}` });
		}
	});
}
