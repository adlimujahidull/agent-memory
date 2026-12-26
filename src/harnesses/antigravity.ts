import {
	copyFileSync,
	existsSync,
	mkdirSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	MARKER_TAG,
	markers,
	markerSet,
	hasMarkedBlock,
	upsertMarkedBlock,
	exciseAllMarkedBlocks,
	exciseLegacyBlocks,
} from "../core/marked.ts";
import { instructionText } from "../core/instructions.ts";
import { nodeBin } from "../core/nodebin.ts";
import { atomicWriteFileSync } from "../core/fsutil.ts";
import {
	backupOnce,
	readRequiredText,
	readText,
	recordEdit,
	recordFile,
	strayMemoryPaths,
	strayPathsCheck,
	withManifestRecord,
	type Ctx,
	type InstallReport,
} from "../core/adapter-kit.ts";

export interface Check {
	name: string;
	ok: boolean;
	detail?: string;
	/** ok but worth a look: shown as ⚠, exit code unaffected */
	warn?: boolean;
}

const HARNESS_KEY = "antigravity";
const HOOK_KEY = "agent-memory";
const MD_MARKERS = markerSet("html");
const SESSION_START_SIG = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+session-start-antigravity(?:\s|$)/;
const PRE_INVOCATION_SIG = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+pre-invocation-antigravity(?:\s|$)/;
const CAPTURE_SIG = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+capture --harness=antigravity(?:\s|$)/;
const HANDOFF_SIG = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+handoff --harness=antigravity(?:\s|$)/;

export function detect(): boolean {
	const gem = geminiDir();
	return (
		existsSync(join(gem, "config")) ||
		existsSync(join(gem, "antigravity")) ||
		existsSync(join(gem, "antigravity-cli")) ||
		existsSync(join(gem, "antigravity-ide"))
	);
}

function geminiDir(): string {
	return join(homedir(), ".gemini");
}
function configDir(): string {
	return join(geminiDir(), "config");
}
function hooksJsonPath(): string {
	return join(configDir(), "hooks.json");
}
function geminiMdPath(): string {
	return join(geminiDir(), "GEMINI.md");
}
function skillFilePath(): string {
	return join(configDir(), "skills", "agent-memory-audit", "SKILL.md");
}

function hookCommand(root: string, sub: string): string {
	return `"${nodeBin()}" "${join(root, "bin", "cli.js")}" --home="${root}" ${sub}`;
}

export function sessionStartCommand(root: string): string {
	return hookCommand(root, "session-start-antigravity");
}
export function preInvocationCommand(root: string): string {
	return hookCommand(root, "pre-invocation-antigravity");
}
export function captureCommand(root: string): string {
	return hookCommand(root, "capture --harness=antigravity");
}
export function handoffCommand(root: string): string {
	return hookCommand(root, "handoff --harness=antigravity");
}

export function hookSpec(root: string) {
	return {
		SessionStart: [{ type: "command", command: sessionStartCommand(root), timeout: 10 }],
		PreInvocation: [{ type: "command", command: preInvocationCommand(root), timeout: 10 }],
		PostToolUse: [
			{
				matcher: "run_command",
				hooks: [{ type: "command", command: captureCommand(root), timeout: 10 }],
			},
		],
		Stop: [{ type: "command", command: handoffCommand(root), timeout: 10 }],
	};
}

function auditSkillText(root: string): string {
	return `---
name: agent-memory-audit
description: >-
  Run the agent-memory health audit on this project's shared memory home and
  repair flagged frontmatter, staleness, or MEMORY.md index issues. Use when the
  user asks to audit, doctor, check, or clean up project memory.
---

# agent-memory audit

Run the shared-memory health audit from the project's working directory:

\`\`\`bash
"${nodeBin()}" "${join(root, "bin", "cli.js")}" audit
\`\`\`

Exit \`0\` = healthy. If it exits \`1\`, inspect the flagged files and apply the minimal fix per the shared-memory rules in \`GEMINI.md\`:

- **stale**: refresh content to current truth and update \`metadata.modified\` to today's ISO date; if obsolete, report that instead of re-dating.
- **frontmatter**: ensure \`name\`, \`description\`, \`tags\`, and \`metadata.modified\` match the standard.
- **index**: repair \`MEMORY.md\` ↔ disk mismatches so every topic file is indexed once and every index link resolves.

Re-run the audit command after editing and confirm it exits \`0\`.
`;
}

type FlatHandler = { type?: string; command?: string; timeout?: number; [k: string]: unknown };
type GroupedHandler = { matcher?: string; hooks?: FlatHandler[]; [k: string]: unknown };

function flatCommands(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	return list.map((h) => (h && typeof h === "object" && typeof (h as FlatHandler).command === "string" ? (h as FlatHandler).command! : ""));
}

function groupedCommands(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	return list.flatMap((g) => flatCommands((g as GroupedHandler | null | undefined)?.hooks));
}

function readHooksObject(p: string): Record<string, unknown> {
	const text = readRequiredText(p);
	if (!text.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`agent-memory: ${p} is not valid JSON — refusing to auto-wire. Fix the file and re-run install.`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(
			`agent-memory: ${p} does not contain a JSON object at the top level (type: ${Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed}); refusing to auto-wire. Fix the file and re-run install.`,
		);
	}
	return parsed as Record<string, unknown>;
}

function wireHooks(ctx: Ctx): void {
	const p = hooksJsonPath();
	const current = readRequiredText(p);
	const hooksJson = readHooksObject(p);
	const nextObj = { ...hooksJson, [HOOK_KEY]: hookSpec(ctx.root) };
	const next = JSON.stringify(nextObj, null, 2) + "\n";
	if (next === current) return;
	const backupPath = backupOnce(ctx, p, "edit");
	mkdirSync(configDir(), { recursive: true });
	atomicWriteFileSync(p, next);
	recordEdit(ctx, p, "json", backupPath);
}

function unwireHooks(ctx: Ctx): void {
	const p = hooksJsonPath();
	if (!existsSync(p)) return;
	let hooksJson: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readText(p) ?? "") as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
		hooksJson = parsed as Record<string, unknown>;
	} catch {
		ctx.lines.push(`warn: unparseable ${p}; leaving untouched`);
		return;
	}
	if (!(HOOK_KEY in hooksJson)) return;
	const next = { ...hooksJson };
	delete next[HOOK_KEY];
	if (Object.keys(next).length === 0) {
		rmSync(p, { force: true });
		ctx.lines.push(`removed: ${p}`);
		return;
	}
	atomicWriteFileSync(p, JSON.stringify(next, null, 2) + "\n");
	ctx.lines.push(`edit(json): ${p}`);
}

export function install(o: { root: string }): InstallReport {
	return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
		// 1. ~/.gemini/config/hooks.json (SessionStart + PreInvocation + PostToolUse + Stop)
		wireHooks(ctx);

		// 2. ~/.gemini/config/skills/agent-memory-audit/SKILL.md
		const skillFile = skillFilePath();
		const skillBackup = backupOnce(ctx, skillFile, "file");
		mkdirSync(dirname(skillFile), { recursive: true });
		atomicWriteFileSync(skillFile, auditSkillText(ctx.root));
		recordFile(ctx, skillFile, skillBackup);

		// 3. ~/.gemini/GEMINI.md marked block
		const mdPath = geminiMdPath();
		const current = readRequiredText(mdPath);
		const adopted = exciseLegacyBlocks(current, MD_MARKERS);
		const m = markers(MARKER_TAG, "html");
		const want = instructionText(ctx.root).trim();
		const hasBlock = hasMarkedBlock(adopted, m);
		const blockMatches = hasBlock
			? adopted
					.slice(adopted.indexOf(m.begin) + m.begin.length, adopted.indexOf(m.end, adopted.indexOf(m.begin)))
					.trim() === want
			: false;
		if (adopted === current && hasBlock && blockMatches) {
			ctx.lines.push(`ok: ${mdPath} block already up to date`);
		} else {
			const next = upsertMarkedBlock(adopted, m, instructionText(ctx.root));
			const backupPath = backupOnce(ctx, mdPath, "edit");
			mkdirSync(geminiDir(), { recursive: true });
			atomicWriteFileSync(mdPath, next);
			recordEdit(ctx, mdPath, "marked-block", backupPath);
		}
		for (const hit of strayMemoryPaths(mdPath, ctx.root, MD_MARKERS)) {
			ctx.lines.push(`warn: memory path outside the agent-memory block points elsewhere — ${hit}`);
		}
	});
}

export function remove(o: { root: string }): InstallReport {
	return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
		unwireHooks(ctx);

		const skillFile = skillFilePath();
		const skillEntry = ctx.record.files.find((f) => f.path === skillFile);
		if (skillEntry?.backupPath && existsSync(skillEntry.backupPath)) {
			copyFileSync(skillEntry.backupPath, skillFile);
			ctx.lines.push(`restored: ${skillFile} (from ${skillEntry.backupPath})`);
		} else if (skillEntry && existsSync(skillFile)) {
			rmSync(skillFile, { force: true });
			try { rmdirSync(dirname(skillFile)); } catch { /* non-empty or missing */ }
			ctx.lines.push(`removed: ${skillFile}`);
		}

		const mdPath = geminiMdPath();
		const current = readText(mdPath);
		if (current === null) {
			ctx.lines.push(`warn: cannot read ${mdPath} — leaving untouched`);
		} else if (current !== "") {
			const next = exciseAllMarkedBlocks(current, MD_MARKERS);
			if (next !== current) {
				atomicWriteFileSync(mdPath, next);
				ctx.lines.push(`edit(marked-block): ${mdPath}`);
			}
		}

		ctx.record.files = [];
		ctx.record.edits = [];
	});
}

export function checks(o: { root: string }): Check[] {
	const out: Check[] = [];

	// hooks-json
	{
		const p = hooksJsonPath();
		let ok = false;
		let detail: string | undefined;
		if (!existsSync(p)) {
			detail = `${p} does not exist`;
		} else {
			const text = readText(p);
			if (text === null) {
				detail = `cannot read ${p}`;
			} else {
				try {
					const parsed = JSON.parse(text) as Record<string, unknown>;
					const entry = parsed && typeof parsed === "object" && !Array.isArray(parsed)
						? (parsed[HOOK_KEY] as Record<string, unknown> | undefined)
						: undefined;
					const ssCmds = flatCommands(entry?.SessionStart);
					const preCmds = flatCommands(entry?.PreInvocation);
					const capCmds = groupedCommands(entry?.PostToolUse);
					const stopCmds = flatCommands(entry?.Stop);
					const hasSs = ssCmds.some((c) => SESSION_START_SIG.test(c));
					const hasPre = preCmds.some((c) => PRE_INVOCATION_SIG.test(c));
					const hasCap = capCmds.some((c) => CAPTURE_SIG.test(c));
					const hasStop = stopCmds.some((c) => HANDOFF_SIG.test(c));
					if (!entry || typeof entry !== "object") {
						detail = `${HOOK_KEY} hook entry missing`;
					} else if (!hasSs) {
						detail = "SessionStart hook not wired";
					} else if (!hasPre) {
						detail = "PreInvocation hook not wired";
					} else if (!hasCap) {
						detail = "PostToolUse capture hook not wired";
					} else if (!hasStop) {
						detail = "Stop handoff hook not wired";
					} else {
						const ssCmd = ssCmds.find((c) => SESSION_START_SIG.test(c));
						const node = ssCmd?.match(/^(?:AGENT_MEMORY_HOME="[^"]*" )?"([^"]+)"/)?.[1];
						if (node && !existsSync(node)) {
							detail = `node binary ${node} no longer exists — re-run init`;
						} else {
							ok = true;
						}
					}
				} catch (e) {
					detail = `unparseable: ${(e as Error).message}`;
				}
			}
		}
		out.push({ name: "hooks-json", ok, detail });
	}

	// skill-file
	{
		const p = skillFilePath();
		const ok = existsSync(p);
		out.push({ name: "skill-file", ok, detail: ok ? undefined : `${p} missing` });
	}

	// gemini-md-block
	{
		const p = geminiMdPath();
		let ok = false;
		let detail: string | undefined;
		if (!existsSync(p)) {
			detail = `${p} does not exist`;
		} else {
			const text = readText(p) ?? "";
			const m = markers(MARKER_TAG, "html");
			ok = text.includes(m.begin) && text.includes(m.end);
			if (ok) {
				const legacy = MD_MARKERS.slice(1).some((mm) => text.includes(mm.begin) && text.includes(mm.end));
				if (legacy) detail = "legacy harness-memory block still present — re-run init to migrate";
			} else {
				detail = "agent-memory block missing";
			}
		}
		out.push({ name: "gemini-md-block", ok, detail });
	}

	out.push(strayPathsCheck("gemini-md-paths", strayMemoryPaths(geminiMdPath(), o.root, MD_MARKERS)));

	return out;
}
