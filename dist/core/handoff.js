import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteFileSync } from "./fsutil.js";
import { listSessions, readSession, sessionSlug } from "./scratchpad.js";
const MAX_BYTES = 2048;
const UNRESOLVED_WINDOW_MS = 10 * 60 * 1000;
const POINTER_MAX_AGE_MS = 48 * 3_600_000;
const TOP_N = 5;
const NEXT_STEP = {
    "infra/flaky": "Retry the failing command; if the signature repeats, check the service/registry before changing code.",
    "code/test": "Re-run the failing command and fix the failing test/build error shown in the tail.",
    "tool-error": "Inspect the tool/MCP configuration; the failure was in the tool framework, not the command.",
    unknown: "Read the scratchpad entry tail and classify the failure before retrying.",
};
function isUnresolved(e, tEnd) {
    if (e.resolved)
        return false;
    return Date.parse(e.lastSeen) >= tEnd - UNRESOLVED_WINDOW_MS;
}
export function renderHandoff(input, entries, now) {
    const tEnd = Math.max(...entries.map((e) => Date.parse(e.lastSeen)));
    // Newest first: file order is creation order, and a dedupe bump can make an older entry the latest one seen.
    const unresolved = entries
        .filter((e) => isUnresolved(e, tEnd))
        .sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
    const earlier = entries.filter((e) => !isUnresolved(e, tEnd));
    const top = unresolved[0];
    const lines = [
        "---",
        `session: ${input.sessionId}`,
        `harness: ${input.harness}`,
        `ended_at: ${now.toISOString()}`,
        `unresolved: ${unresolved.length}`,
        `top_signature: "${(top?.signature ?? "").slice(0, 60)}"`,
        "---",
        "",
        `# Session handoff — ${now.toISOString().slice(0, 10)}`,
        "",
        "## Unresolved (still failing near session end)",
        ...unresolved.slice(0, TOP_N).map((e, i) => `${i + 1}. [${e.class}] ${e.signature} ×${e.count} — last: ${e.lastSeen}\n   tail: ${e.tail.slice(-200).replace(/\n/g, " ")}`),
        "",
        "## Earlier failures (not seen again)",
        ...(earlier.length
            ? earlier.slice(0, TOP_N).map((e) => `- [${e.class}] ${e.signature} ×${e.count}`)
            : ["- (none)"]),
        "",
        "## State",
        "See NOW.md in this project's memory home.",
        "",
        "## Suggested next step",
        top ? (NEXT_STEP[top.class] ?? NEXT_STEP.unknown) : "(no unresolved failures)",
        "",
    ];
    let out = lines.join("\n");
    if (out.length > MAX_BYTES)
        out = out.slice(0, MAX_BYTES - 20) + "\n(truncated)\n";
    return out;
}
function handoffsDir(memoryDir) {
    return join(memoryDir, "handoffs");
}
export function writeHandoff(memoryDir, input, now = new Date()) {
    try {
        const session = listSessions(memoryDir).find((s) => s.sessionId === sessionSlug(input.sessionId));
        if (!session)
            return null;
        const entries = readSession(session.file);
        if (entries.length === 0)
            return null;
        mkdirSync(handoffsDir(memoryDir), { recursive: true });
        const pad = (n) => String(n).padStart(2, "0");
        const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
        const file = join(handoffsDir(memoryDir), `${stamp}-${session.sessionId.slice(0, 8)}.md`);
        atomicWriteFileSync(file, renderHandoff(input, entries, now));
        return file;
    }
    catch {
        return null; // fail open
    }
}
export function latestHandoff(memoryDir) {
    try {
        const names = readdirSync(handoffsDir(memoryDir)).filter((n) => n.endsWith(".md")).sort();
        if (names.length === 0)
            return null;
        const file = join(handoffsDir(memoryDir), names[names.length - 1]);
        const text = readFileSync(file, "utf-8");
        const unresolved = Number(text.match(/^unresolved: (\d+)$/m)?.[1] ?? 0);
        const topSignature = text.match(/^top_signature: "(.*)"$/m)?.[1] ?? "";
        return { file, unresolved, topSignature };
    }
    catch {
        return null;
    }
}
/** Handoff logical time comes from the filename stamp (local time), not mtime —
 *  the file's write time can't be backdated by callers/tests. */
function stampMs(file) {
    const m = basename(file).match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})-/);
    if (!m)
        return 0;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
}
/** ≤3-line kick-off pointer (spec §8): only for a fresh handoff with unresolved items. */
export function kickoffPointer(memoryDir, now) {
    const h = latestHandoff(memoryDir);
    if (!h || h.unresolved === 0)
        return null;
    if (now.getTime() - stampMs(h.file) > POINTER_MAX_AGE_MS)
        return null;
    return [
        `The last session ended with ${h.unresolved} unresolved failure(s). Top: ${h.topSignature}`,
        `Full handoff: handoffs/${basename(h.file)} — scratchpad/ has the captured failure events.`,
    ].join("\n");
}
