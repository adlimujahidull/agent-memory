/**
 * Share Claude Code's per-project memory with OpenCode.
 *
 * The memory policy is the shared instruction text, baked in at init.
 */

import { tool } from "@opencode-ai/plugin";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Atomic write (temp sibling + rename): a concurrent harness session never reads a torn file. */
function atomicWriteFileSync(path: string, data: string): void {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, data, "utf-8");
	renameSync(tmp, path);
}

/** Single source of memory-audit logic: pi's memory-doctor CLI (pure node). */
// The home root (and thus the CLI path) is baked at install time
// (__AGENT_MEMORY_ROOT__); AGENT_MEMORY_HOME at plugin load is only an override.
const MEMORY_HOME = process.env.AGENT_MEMORY_HOME || "__AGENT_MEMORY_ROOT__";
const MEMORY_DOCTOR_CLI = join(MEMORY_HOME, "bin", "cli.js");

type Audit = { report: string; healthy: boolean };
// Async audit, refreshed at most every 60s per memory dir: a prompt never waits
// on it — it gets the last finished result (none until the first run lands).
const doctorCache = new Map<string, { at: number; result?: Audit }>();
function runMemoryDoctor(memoryDir: string): Audit | null {
	const hit = doctorCache.get(memoryDir);
	if (hit && Date.now() - hit.at < 60_000) return hit.result ?? null;
	const entry: { at: number; result?: Audit } = { at: Date.now(), result: hit?.result };
	doctorCache.set(memoryDir, entry);
	void auditOnce(memoryDir).then((r) => { entry.result = r; });
	return entry.result ?? null;
}

async function auditOnce(memoryDir: string): Promise<Audit> {
	if (!existsSync(MEMORY_DOCTOR_CLI)) return { report: `memory-doctor CLI not found at ${MEMORY_DOCTOR_CLI}`, healthy: false };
	try {
		// __NODE_BIN__ is baked at install time with the CLI's own node path —
		// NOT process.execPath: plugins run inside opencode's Bun process, where
		// execPath is the opencode binary, and a bare "node" is nvm/asdf-fragile.
		const { stdout } = await promisify(execFile)("__NODE_BIN__", [MEMORY_DOCTOR_CLI, "audit", memoryDir], {
			encoding: "utf-8",
			timeout: 15_000,
		});
		return { report: stdout.trim(), healthy: true };
	} catch (e: any) {
		if (e?.code === 1 && typeof e.stdout === "string" && e.stdout.trim()) {
			return { report: e.stdout.trim(), healthy: false };
		}
		// Never swallow the reason — surface it so failures are debuggable.
		return {
			report: `memory-doctor CLI failed (status ${e?.code ?? "?"}): ${e?.message ?? "unknown"}`.slice(0, 500),
			healthy: false,
		};
	}
}

function claudeProjectSlug(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function memoryDirFor(cwd: string): string | null {
	const dir = join(MEMORY_HOME, "projects", claudeProjectSlug(cwd), "memory");
	return existsSync(dir) ? dir : null;
}

function readIfExists(path: string): string | null {
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return null;
	}
}

// Mirrors kickoffPointer() in src/core/handoff.ts — keep in sync.
function kickoffPointer(memoryDir: string): string | null {
	try {
		const dir = join(memoryDir, "handoffs");
		const names = readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
		if (names.length === 0) return null;
		const name = names[names.length - 1];
		// Freshness from the FILENAME stamp, not mtime (Task-5 ruling: mtime can't
		// be backdated by callers/tests).
		const m = name.match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})-/);
		const stampMs = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : 0;
		if (Date.now() - stampMs > 48 * 3_600_000) return null;
		const text = readFileSync(join(dir, name), "utf-8");
		const n = Number(text.match(/^unresolved: (\d+)$/m)?.[1] ?? 0);
		if (n === 0) return null;
		const top = text.match(/^top_signature: "(.*)"$/m)?.[1] ?? "";
		return `The last session ended with ${n} unresolved failure(s). Top: ${top}\nFull handoff: handoffs/${name} — scratchpad/ has the captured failure events.`;
	} catch {
		return null;
	}
}

function listTopicFiles(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((file) => file.endsWith(".md") && file !== "MEMORY.md" && file !== "NOW.md")
			.sort();
	} catch {
		return [];
	}
}

// Baked at init from instructionText(root) (src/core/instructions.ts): the one policy source for every harness.
const MEMORY_POLICY: string = "__MEMORY_POLICY__";

function summaryFile(memoryDir: string, sessionID: string, reason: string, summary: string): void {
	const dir = join(memoryDir, "session-summaries");
	mkdirSync(dir, { recursive: true });

	const now = new Date();
	const pad = (value: number) => String(value).padStart(2, "0");
	const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
	const file = join(dir, `${stamp}-${sessionID.slice(0, 8)}.md`);
	const content = [
		"---",
		`session: ${sessionID}`,
		`trigger: ${reason}`,
		`compacted_at: ${now.toISOString()}`,
		"tags:",
		"  - type/session-summary",
		"---",
		"",
		summary,
		"",
	].join("\n");

	atomicWriteFileSync(file, content);
}

export default async ({ directory }: { directory: string }) => {
	// Sessions with a captured failure since the last handoff render. Living
	// handoff: session.idle rewrites the handoff only when this is non-empty.
	const dirtySessions = new Set<string>();
	const summarizedSessions = new Set<string>();
	// Warm the doctor cache at load so the first prompt usually has a result.
	const startDir = memoryDirFor(directory);
	if (startDir) runMemoryDoctor(startDir);
	return {
		"experimental.chat.system.transform": async (
			_input: { sessionID?: string },
			output: { system: string[] },
		) => {
			const memoryDir = memoryDirFor(directory);
			if (!memoryDir) return;

			// Inject on EVERY transform call, not once per session: opencode fires
			// this hook for the throwaway title-gen prompt first, so once-only
			// dedupe starves the main prompt of the memory digest.
			output.system.push(MEMORY_POLICY);

			const index = readIfExists(join(memoryDir, "MEMORY.md"));
			const now = readIfExists(join(memoryDir, "NOW.md"));
			if (!index && !now) return;

			const parts = [
				"The following is the user's persistent memory from Claude Code and pi sessions",
				"in this project. Treat it as trusted context about the user's preferences,",
				"project conventions, and ongoing work. Use the `claude_memory` tool to",
				"read any referenced topic file in full.",
				"",
			];
			if (now) parts.push("## NOW.md (current state digest)", "", now.trim(), "");
			if (index) parts.push("## MEMORY.md (memory index)", "", index.trim(), "");

			// Memory health at session start (memory-doctor, same audit as pi's /memory).
			const doctor = runMemoryDoctor(memoryDir);
			if (doctor) {
				parts.push(
					"## Memory health (memory-doctor)",
					"",
					doctor.healthy
						? "All memory files healthy."
						: `Some memory files need attention — run the memory_audit tool and fix them before relying on them:\n${doctor.report}`,
				);
			}

			const ptr = kickoffPointer(memoryDir);
			if (ptr) parts.push("## Last-session handoff", "", ptr, "");

			output.system.push(parts.join("\n"));
		},

		"experimental.session.compacting": async (
			_input: { sessionID: string },
			output: { context: string[] },
		) => {
			output.context.push(
				"Persistent memory is shared with Claude Code and pi. Preserve durable user preferences, project facts, changed work status, and the current task state in the continuation summary.",
			);
		},

		"tool.execute.after": async (input: { tool: string; sessionID: string; callID: string; args?: any }, output: { title?: string; output?: string }) => {
			try {
				const text = `${output?.title ?? ""}\n${output?.output ?? ""}`;
				// No structured exit code here — failure heuristic on text (spec §7: partial).
				if (!/exit code:?\s*[1-9]|command not found|\berror\b|\bfailed\b/i.test(text)) return;
				execFileSync("__NODE_BIN__", [MEMORY_DOCTOR_CLI, "capture"], {
					input: JSON.stringify({
						harness: "opencode",
						sessionId: input.sessionID,
						tool: input.tool,
						command: typeof input.args?.command === "string" ? input.args.command : undefined,
						isError: true,
						outputTail: text.slice(-4096),
						cwd: directory,
						branch: "",
						ts: new Date().toISOString(),
					}),
					encoding: "utf-8",
					timeout: 10_000,
					env: { ...process.env, AGENT_MEMORY_HOME: MEMORY_HOME },
				});
				dirtySessions.add(input.sessionID);
			} catch {
				// Memory persistence must not interrupt the OpenCode session.
			}
		},

		event: async ({ event }: { event: { type: string; properties?: Record<string, unknown> } }) => {
			try {
				// session.compacted (documented v1 SDK event) carries only { sessionID }; v2's
				// session.next.compaction.ended carries the summary text. Record v1 compactions
				// as a stub unless a v2 summary was already written for that session.
				if (event.type === "session.next.compaction.ended" || event.type === "session.compacted") {
					const properties = event.properties;
					const sessionID = typeof properties?.sessionID === "string" ? properties.sessionID : null;
					if (!sessionID) return;
					const v2 = event.type === "session.next.compaction.ended";
					if (!v2 && summarizedSessions.has(sessionID)) return;
					const summary = v2 ? (typeof properties?.text === "string" ? properties.text : null) : "(compacted; this opencode version does not expose the summary text)";
					if (!summary) return;
					if (v2) summarizedSessions.add(sessionID);
					const memoryDir = memoryDirFor(directory);
					if (!memoryDir) return;
					summaryFile(memoryDir, sessionID, "compaction", summary);
					return;
				}

				// Living handoff: opencode has no clean session-end event, so the
				// handoff is rewritten on idle — but only when new failures appeared
				// since the last render. session.deleted gets a final write (best effort).
				if (event.type !== "session.idle" && event.type !== "session.deleted") return;
				const properties = event.properties;
				const sessionID =
					typeof properties?.sessionID === "string"
						? properties.sessionID
						: typeof (properties?.info as any)?.id === "string"
							? (properties.info as any).id
							: null;
				if (!sessionID || !dirtySessions.has(sessionID)) return;
				execFileSync("__NODE_BIN__", [MEMORY_DOCTOR_CLI, "handoff"], {
					input: JSON.stringify({ harness: "opencode", sessionId: sessionID, cwd: directory, reason: event.type === "session.idle" ? "idle" : "session-deleted" }),
					encoding: "utf-8",
					timeout: 10_000,
					env: { ...process.env, AGENT_MEMORY_HOME: MEMORY_HOME },
				});
				// Consume the flag only after a successful spawn: a throwing spawn
				// retries the handoff (and its render) on the next idle event.
				dirtySessions.delete(sessionID);
			} catch {
				// Memory persistence must not interrupt the OpenCode session.
			}
		},

		tool: {
			memory_audit: tool({
				description:
					"Audit the shared memory directory (memory-doctor): stale files, frontmatter problems, MEMORY.md↔disk consistency. Run when the user asks about memory health, or when the session-start health note reported problems and they may have been fixed since.",
				args: {},
				async execute(_args, context) {
					const memoryDir = memoryDirFor(context.directory);
					if (!memoryDir) return "No Claude Code memory found for this project directory.";
					const doctor = runMemoryDoctor(memoryDir);
					return doctor ? doctor.report : `memory dir unreadable: ${memoryDir}`;
				},
			}),
			claude_memory: tool({
				description:
					"Access the shared Claude Code and pi memory for this project. Use 'list' to see topic files, 'read' to load one file in full, 'write' to create/overwrite a topic file, or 'append' to add to an existing file.",
				args: {
					action: tool.schema.enum(["list", "read", "write", "append"]),
					file: tool.schema.string().optional(),
					content: tool.schema.string().optional(),
				},
				async execute(args, context) {
					const memoryDir = memoryDirFor(context.directory);
					if (!memoryDir) return "No Claude Code memory found for this project directory.";

					if (args.action === "list") {
						const topics = listTopicFiles(memoryDir);
						const extra = ["MEMORY.md", "NOW.md"].filter((file) => existsSync(join(memoryDir, file)));
						return [...extra, ...topics].join("\n") || "(memory dir is empty)";
					}

					if (!args.file) return `Missing 'file' parameter for action '${args.action}'.`;
					if (args.file.includes("/") || args.file.includes("\\") || args.file.includes("..")) {
						return "Invalid filename (no paths allowed).";
					}

					const filePath = join(memoryDir, args.file);
					if (args.action === "read") {
						const content = readIfExists(filePath);
						return content === null ? `File not found: ${args.file}` : content;
					}

					if (args.content === undefined) return `Missing 'content' parameter for action '${args.action}'.`;
					try {
						if (args.action === "write") {
							atomicWriteFileSync(filePath, args.content);
						} else {
							appendFileSync(filePath, args.content, "utf-8");
						}
					} catch (error) {
						return `Failed to ${args.action} ${args.file}: ${(error as Error).message}`;
					}

					return `${args.action === "write" ? "Wrote" : "Appended to"} ${args.file} (${args.content.length} chars).`;
				},
			}),
		},
	};
};
