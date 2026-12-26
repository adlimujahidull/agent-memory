import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { latestHandoff } from "./handoff.js";
import { listSessions, readSession } from "./scratchpad.js";
import { isSignatureCovered, topicFiles } from "./recall.js";
export function findLessonCandidates(input) {
    const limit = input.limit ?? 3;
    const unresolved = new Set(input.latestUnresolved);
    const bySig = new Map();
    for (const s of input.sessions) {
        for (const e of s.entries) {
            const cur = bySig.get(e.signature) ?? { sessions: new Set(), file: s.file };
            cur.sessions.add(s.sessionId);
            cur.file = s.file;
            bySig.set(e.signature, cur);
        }
    }
    const out = [];
    for (const [signature, info] of bySig) {
        const n = info.sessions.size;
        if (n < 2)
            continue;
        const covered = isSignatureCovered(signature, input.topicContents);
        const pointer = `scratchpad/${basename(info.file)}`;
        if (!unresolved.has(signature) && !covered) {
            out.push({ signature, kind: "resolution-pair", sessions: n, pointer });
        }
        else if (n >= 3 && !covered) {
            out.push({ signature, kind: "repeating-uncovered", sessions: n, pointer });
        }
    }
    return out.sort((a, b) => b.sessions - a.sessions).slice(0, limit);
}
function slugifySignature(signature, taken) {
    const raw = signature
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48)
        .replace(/-+$/g, "");
    const base = raw || "lesson";
    let filename = `${base}.md`;
    let suffix = 2;
    while (taken.has(filename)) {
        filename = `${base}-${suffix}.md`;
        suffix++;
    }
    taken.add(filename);
    return filename;
}
function titleFromSignature(signature) {
    const clean = signature.replace(/[\r\n]+/g, " ").replace(/[\[\]]/g, "").trim();
    const clipped = clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
    return clipped || "Recurring failure lesson";
}
function findMatchingEntry(sessions, signature) {
    let match;
    for (const s of sessions) {
        for (const e of s.entries) {
            if (e.signature !== signature)
                continue;
            if (!match)
                match = e;
            else if (!match.command && e.command)
                match = e;
        }
    }
    return match;
}
function loadDistillContext(memoryDir) {
    const sessions = listSessions(memoryDir).map((s) => ({
        sessionId: s.sessionId,
        file: s.file,
        entries: readSession(s.file),
    }));
    const latest = latestHandoff(memoryDir);
    let latestUnresolved = [];
    if (latest) {
        try {
            const text = readFileSync(latest.file, "utf-8");
            latestUnresolved = [...text.matchAll(/^\d+\. \[[^\]]+\] (.+?) ×\d+ — last:/gm)].map((m) => m[1]);
        }
        catch {
            latestUnresolved = [];
        }
    }
    const existingTopics = topicFiles(memoryDir);
    const topicContents = existingTopics.map((n) => {
        try {
            return readFileSync(join(memoryDir, n), "utf-8");
        }
        catch {
            return "";
        }
    });
    const candidates = findLessonCandidates({ sessions, latestUnresolved, topicContents });
    return { sessions, existingTopics, candidates };
}
/** Collect lesson candidates directly from a memory home directory (fail-open). */
export function collectLessonCandidates(memoryDir) {
    try {
        return loadDistillContext(memoryDir).candidates;
    }
    catch {
        return [];
    }
}
/**
 * Scan scratchpads, latest handoff, and topic files in `memoryDir` and build
 * actionable topic-file stubs + `MEMORY.md` index lines for each lesson candidate.
 */
export function buildDistillPlan(memoryDir, now = new Date()) {
    const { sessions, existingTopics, candidates } = loadDistillContext(memoryDir);
    if (candidates.length === 0)
        return [];
    const today = now.toISOString().slice(0, 10);
    const taken = new Set([...existingTopics, "MEMORY.md", "NOW.md"]);
    return candidates.map((candidate) => {
        const filename = slugifySignature(candidate.signature, taken);
        const stem = filename.slice(0, -3);
        const title = titleFromSignature(candidate.signature);
        const entry = findMatchingEntry(sessions, candidate.signature);
        const safeSig = candidate.signature.replace(/[\r\n]+/g, " ");
        const indexSummary = safeSig.replace(/[\[\]]/g, "").trim().slice(0, 80);
        const indexLine = `- [${title}](${filename}) — ${candidate.kind} (${candidate.sessions} sessions). Read when: encountering ${indexSummary}.`;
        const desc = `Lesson stub for ${candidate.kind}: ${safeSig.slice(0, 100)}`;
        const tailSnippet = entry?.tail ? entry.tail.trim().slice(-500).replace(/```/g, "'''") : "";
        const lines = [
            "---",
            `name: ${stem}`,
            `description: ${JSON.stringify(desc)}`,
            "tags:",
            "  - type/feedback",
            "metadata:",
            "  node_type: memory",
            "  type: feedback",
            `  modified: ${today}`,
            `source: ${candidate.pointer}`,
            "---",
            "",
            `# ${title}`,
            "",
            `- **Signature**: ${safeSig}`,
            `- **Pattern**: ${candidate.kind} (${candidate.sessions} sessions)`,
            ...(entry?.command ? [`- **Command**: \`${entry.command.replace(/`/g, "'")}\``] : []),
            "",
            ...(tailSnippet ? ["## Observed tail", "", "```", tailSnippet, "```", ""] : []),
            "## Resolution",
            "",
            "TODO: record root cause and verified fix.",
            "",
        ];
        return {
            candidate,
            filename,
            indexLine,
            markdown: lines.join("\n"),
        };
    });
}
