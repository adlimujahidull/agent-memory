import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { atomicWriteFileSync, withFileLock } from "./fsutil.js";
import { classify, normalizeSignature, redact } from "./classify.js";
const MAX_TAIL = 1024;
const MAX_UNIQUE_SIGS = 100;
const DEFAULT_TTL_DAYS = 14;
const OVERFLOW = "\n## overflow — cap reached; further new signatures dropped\n";
function scratchDir(memoryDir) {
    return join(memoryDir, "scratchpad");
}
/** Session ids come from harnesses — this is the sanitized filename stem used for a session's scratchpad file. */
export function sessionSlug(sessionId) {
    return sessionId.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 64) || "unknown";
}
function sessionFile(memoryDir, sessionId) {
    return join(scratchDir(memoryDir), sessionSlug(sessionId) + ".md");
}
function pendingRecallFile(memoryDir, sessionId) {
    return join(scratchDir(memoryDir), `recall-${sessionSlug(sessionId)}.txt`);
}
function sanitizeCommand(cmd) {
    return redact(cmd).replace(/`/g, "'").slice(0, 200);
}
/** git branch for the entry; "" on any failure. timeout is mandatory (stall gotcha). */
export function currentBranch(cwd) {
    try {
        const r = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf-8", timeout: 2000 });
        return r.status === 0 ? r.stdout.trim() : "";
    }
    catch {
        return "";
    }
}
function header(ev) {
    return [`---`, `session: ${ev.sessionId}`, `harness: ${ev.harness}`, `started: ${ev.ts}`, `branch: ${ev.branch}`, `---`, ""].join("\n");
}
function renderEntry(e) {
    const cmd = e.command ? `- cmd: \`${e.command}\`\n` : "";
    const resolved = e.resolved ? `- resolved: ${e.resolved}\n` : "";
    return [
        `## ${e.ts} · ${e.tool} · ${e.class}`,
        cmd +
            `- sig: ${e.signature}\n` +
            `- count: ${e.count}\n` +
            `- last: ${e.lastSeen}\n` +
            `- cwd: ${e.cwd} · branch: ${e.branch}\n` +
            resolved +
            "- tail:\n  ```",
        ...e.tail.split("\n").map((l) => "  " + l),
        "  ```",
        "",
    ].join("\n");
}
/** Escape for RegExp, then anchor to a full sig line (dedupe must not match
 *  mid-line: signatures are attacker-controlled text). */
function sigLine(signature) {
    return new RegExp(`^- sig: ${signature.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m");
}
export function appendFailure(memoryDir, ev) {
    try {
        rotateScratchpads(memoryDir, new Date());
        mkdirSync(scratchDir(memoryDir), { recursive: true });
        const file = sessionFile(memoryDir, ev.sessionId);
        const tail = redact(ev.outputTail).slice(-MAX_TAIL);
        // Sanitize for the block format: tails/commands must not contain the
        // fence (```) or inline-code backtick that the parser delimits on.
        const safeTail = tail.replace(/```/g, "'''");
        const entry = {
            ts: ev.ts,
            tool: ev.tool,
            class: classify(ev),
            command: ev.command ? sanitizeCommand(ev.command) : undefined,
            signature: normalizeSignature(redact(ev.outputTail)) || "unknown failure",
            count: 1,
            lastSeen: ev.ts,
            cwd: ev.cwd,
            branch: ev.branch,
            tail: safeTail,
        };
        // Header check, read, and rewrite share one lock: an unlocked dedupe rewrite would clobber concurrent appends.
        return withFileLock(file, () => {
            if (!existsSync(file))
                atomicWriteFileSync(file, header(ev));
            const text = readFileSync(file, "utf-8");
            const sigRe = sigLine(entry.signature);
            let hit = -1;
            const blocks = text.split(/(?=^## )/m);
            for (let i = 0; i < blocks.length; i++)
                if (sigRe.test(blocks[i])) {
                    hit = i;
                    break;
                }
            if (hit !== -1) {
                // Dedupe (retry-collapse): bump count + lastSeen inside the
                // existing block instead of appending a new one, and clear any prior resolved marker.
                const tailIdx = blocks[hit].indexOf("\n- tail:\n");
                const meta = tailIdx === -1 ? blocks[hit] : blocks[hit].slice(0, tailIdx);
                const rest = tailIdx === -1 ? "" : blocks[hit].slice(tailIdx);
                blocks[hit] =
                    meta
                        .replace(/- count: (\d+)/, (_m, n) => `- count: ${Number(n) + 1}`)
                        .replace(/- last: .+/, `- last: ${ev.ts}`)
                        .replace(/\n- resolved: .+/m, "") + rest;
                atomicWriteFileSync(file, blocks.join(""));
                return { appended: true };
            }
            if ((text.match(/- sig:/g) ?? []).length >= MAX_UNIQUE_SIGS) {
                if (!text.includes("overflow — cap reached"))
                    appendFileSync(file, OVERFLOW, "utf-8");
                return { appended: false, reason: "cap" };
            }
            appendFileSync(file, renderEntry(entry), "utf-8");
            return { appended: true };
        });
    }
    catch {
        return { appended: false, reason: "error" }; // fail open (spec §10)
    }
}
/** Mark open failure blocks matching `command` in this session as resolved; returns true if any updated. */
export function markResolved(memoryDir, sessionId, command, ts) {
    try {
        const target = sanitizeCommand(command.trim());
        if (!target)
            return false;
        const file = sessionFile(memoryDir, sessionId);
        if (!existsSync(file))
            return false;
        return withFileLock(file, () => {
            if (!existsSync(file))
                return false;
            const blocks = readFileSync(file, "utf-8").split(/(?=^## )/m);
            let changed = false;
            for (let i = 0; i < blocks.length; i++) {
                const block = blocks[i];
                if (!block.startsWith("## "))
                    continue;
                const tailIdx = block.indexOf("\n- tail:\n");
                if (tailIdx === -1)
                    continue;
                const meta = block.slice(0, tailIdx);
                if (/^- resolved:/m.test(meta))
                    continue;
                const cmdMatch = meta.match(/^- cmd: `([^`]*)`$/m);
                if (!cmdMatch || cmdMatch[1].trim() !== target)
                    continue;
                blocks[i] = meta + `\n- resolved: ${ts.trim()}` + block.slice(tailIdx);
                changed = true;
            }
            if (changed)
                atomicWriteFileSync(file, blocks.join(""));
            return changed;
        });
    }
    catch {
        return false; // fail open
    }
}
/** Persist a pending recall message for the next PreInvocation hook in this session (fail-open). */
export function writePendingRecall(memoryDir, sessionId, message) {
    try {
        mkdirSync(scratchDir(memoryDir), { recursive: true });
        atomicWriteFileSync(pendingRecallFile(memoryDir, sessionId), message);
    }
    catch { /* fail open */ }
}
/** Read and delete a pending recall message for this session; returns null if absent. */
export function consumePendingRecall(memoryDir, sessionId) {
    const file = pendingRecallFile(memoryDir, sessionId);
    try {
        const text = readFileSync(file, "utf-8");
        try {
            unlinkSync(file);
        }
        catch { /* ignore */ }
        return text.trim() ? text : null;
    }
    catch {
        return null;
    }
}
export function rotateScratchpads(memoryDir, now, ttlDays = DEFAULT_TTL_DAYS) {
    const deleted = [];
    for (const sub of ["scratchpad", "handoffs"]) {
        let names;
        try {
            names = readdirSync(join(memoryDir, sub));
        }
        catch {
            continue;
        }
        for (const name of names) {
            const isRecallTxt = sub === "scratchpad" && name.startsWith("recall-") && name.endsWith(".txt");
            if (!name.endsWith(".md") && !isRecallTxt)
                continue;
            const p = join(memoryDir, sub, name);
            try {
                if (now.getTime() - statSync(p).mtimeMs > ttlDays * 86_400_000) {
                    unlinkSync(p);
                    deleted.push(p);
                }
            }
            catch { /* ignore */ }
        }
    }
    return deleted;
}
export function listSessions(memoryDir) {
    try {
        return readdirSync(scratchDir(memoryDir))
            .filter((n) => n.endsWith(".md"))
            .map((n) => {
            const file = join(scratchDir(memoryDir), n);
            return { sessionId: n.slice(0, -3), file, mtimeMs: statSync(file).mtimeMs };
        })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
    }
    catch {
        return [];
    }
}
const BLOCK = /^## (\S+) · (\S+) · (\S+)\n(?:- cmd: `([^`]*)`\n)?- sig: (.+)\n- count: (\d+)\n- last: (\S+)\n- cwd: (.+) · branch: (.*)\n(?:- resolved: (\S+)\n)?- tail:\n  ```\n([\s\S]*?)\n  ```/gm;
export function readSession(file) {
    let text;
    try {
        text = readFileSync(file, "utf-8");
    }
    catch {
        return [];
    }
    const out = [];
    // Per-chunk matching: a block with a missing closing fence must not
    // swallow the following block via BLOCK's lazy tail group.
    const chunks = text.split(/(?=^## )/m);
    for (const chunk of chunks) {
        for (const m of (chunk + "\n").matchAll(BLOCK)) {
            const count = Number(m[6]);
            if (!Number.isFinite(count) || count < 1)
                continue; // corrupted count → skip block
            out.push({
                ts: m[1], tool: m[2], class: m[3],
                command: m[4] || undefined, signature: m[5], count,
                lastSeen: m[7], cwd: m[8], branch: m[9],
                ...(m[10] ? { resolved: m[10] } : {}),
                tail: m[11].split("\n").map((l) => l.replace(/^  /, "")).join("\n"),
            });
        }
    }
    return out;
}
