import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { auditDir, renderReport } from "../core/audit.js";
import { collectLessonCandidates } from "../core/distill.js";
import { topicFiles } from "../core/recall.js";
import { existingGlobalMemoryHome, existingMemoryHomeFor, findSplitMemoryAlias, homeRoot } from "../core/paths.js";
import { migrationProblems, planLegacyMigrations } from "../core/migrate.js";
import * as antigravity from "../harnesses/antigravity.js";
import * as claudeCode from "../harnesses/claude-code.js";
import * as codex from "../harnesses/codex.js";
import * as opencode from "../harnesses/opencode.js";
import { checkMcp } from "../mcp/config.js";
/** Read-only view over the adapters' detect + checks (doctor never installs). */
const HARNESS_CHECKS = [
    { name: "claude-code", detect: claudeCode.detect, checks: claudeCode.checks },
    { name: "codex", detect: codex.detect, checks: codex.checks },
    { name: "opencode", detect: opencode.detect, checks: opencode.checks },
    { name: "antigravity", detect: antigravity.detect, checks: antigravity.checks },
];
/** Harness wiring status for the one-line `status` output. */
function harnessStatus(name, checks) {
    if (checks.some((c) => !c.ok))
        return "unwired";
    if (name === "codex") {
        const trust = checks.find((c) => c.name === "codex-trust");
        if (trust?.detail === "trust pending")
            return "pending";
    }
    return "ok";
}
function auditHome(dir) {
    const result = auditDir(dir);
    return result
        ? { dir, report: result.report, fileCount: result.fileCount }
        : { dir, warning: `cannot read ${dir}` };
}
function isUnreadable(a) {
    return Boolean(a && a.dir !== null && a.warning !== undefined);
}
function auditProblems(a) {
    if (!a.report)
        return 0;
    return a.report.report.filter((f) => f.issues.length > 0).length + a.report.indexProblems.length;
}
/** Pointer-memory re-verification nag (spec §11): a topic with `source:`
 *  frontmatter whose source is gone (TTL-rotated) or newer than the topic may
 *  be stale. Advisory only — fails open (empty list). */
function collectPointers(dir) {
    const out = [];
    try {
        for (const name of topicFiles(dir)) {
            const text = readFileSync(join(dir, name), "utf-8").slice(0, 2048); // frontmatter lives at the top
            const m = text.match(/^source:\s*(.+)$/m);
            if (!m)
                continue;
            const src = join(dir, m[1].trim());
            let st;
            try {
                st = statSync(src);
            }
            catch {
                out.push({ file: name, issue: "source-missing", source: m[1].trim() });
                continue;
            }
            const mod = text.match(/modified:\s*(\d{4}-\d{2}-\d{2})/);
            const modifiedMs = mod ? Date.parse(mod[1]) : 0;
            // `modified:` is date-granular (UTC midnight); nag only when the source
            // is strictly newer than that DAY — same-day promotion is the main flow.
            if (st.mtimeMs >= modifiedMs + 86_400_000)
                out.push({ file: name, issue: "source-newer", source: m[1].trim() });
        }
    }
    catch { /* advisory — fail open */ }
    return out;
}
export async function runDoctor(opts) {
    // 1. Read-only: report legacy homes that `agent-memory migrate` would move (doctor never moves anything).
    const plan = planLegacyMigrations();
    const migrations = { pending: plan.moves, errors: migrationProblems(plan) };
    // 2. Memory audit for the current directory (and global memory, if present).
    // No project home is a WARNING, not an error — a fresh machine is not sick.
    // An EXISTING but unreadable home is a PROBLEM (exit 1): the audit silently
    // cannot do its job.
    const dir = existingMemoryHomeFor(process.cwd());
    const audit = dir
        ? auditHome(dir)
        : { dir: null, warning: "no memory home for this directory" };
    const globalDir = existingGlobalMemoryHome();
    const globalAudit = globalDir ? auditHome(globalDir) : undefined;
    // 3. Wiring checks for every DETECTED harness (read-only over adapters).
    const root = homeRoot();
    const checks = HARNESS_CHECKS.filter((a) => a.detect()).map((a) => {
        const list = a.checks({ root });
        const mcp = checkMcp(a.name, root);
        if (mcp)
            list.push(mcp);
        return { harness: a.name, checks: list };
    });
    const splitAlias = findSplitMemoryAlias(process.cwd());
    if (splitAlias) {
        checks.push({
            harness: "paths",
            checks: [
                {
                    name: "split-memory-alias",
                    ok: true,
                    warn: true,
                    detail: `both a canonical repo memory dir (${splitAlias.canonical}) and a raw symlink/worktree/subdir dir (${splitAlias.raw}) exist`,
                },
            ],
        });
    }
    const result = { audit, ...(globalAudit ? { globalAudit } : {}), checks, migrations };
    // Advisory only — never affects the exit code.
    result.lessons = dir ? collectLessonCandidates(dir) : [];
    const pointers = dir ? collectPointers(dir) : [];
    result.pointers = pointers.map(({ file, issue }) => ({ file, issue }));
    const failed = checks.some((h) => h.checks.some((c) => !c.ok)) ||
        auditProblems(audit) > 0 ||
        isUnreadable(audit) ||
        (globalAudit ? auditProblems(globalAudit) > 0 : false) ||
        isUnreadable(globalAudit) ||
        migrations.errors.length > 0;
    // 4. Report.
    if (opts.json) {
        console.log(JSON.stringify(result));
    }
    else {
        console.log("== memory audit ==");
        for (const a of globalAudit ? [audit, globalAudit] : [audit]) {
            if (a.warning)
                console.log(`⚠️ ${a.warning}`);
            else if (a.report)
                console.log(renderReport(a.dir ?? "", a.report, a.fileCount ?? 0));
        }
        if (checks.length === 0) {
            console.log("\n== harness checks ==\n   (no harnesses detected)");
        }
        else {
            console.log("\n== harness checks ==");
            for (const h of checks) {
                console.log(` ${h.harness}:`);
                for (const c of h.checks)
                    console.log(`   ${!c.ok ? "✗" : c.warn ? "⚠" : "✓"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
            }
        }
        console.log("\n== migrations ==");
        if (migrations.pending.length === 0 && migrations.errors.length === 0)
            console.log("   (nothing to migrate)");
        for (const m of migrations.pending)
            console.log(`   would move ${m.from} → ${m.to}`);
        if (migrations.pending.length > 0)
            console.log("   run `agent-memory migrate` to apply");
        for (const e of migrations.errors)
            console.log(`   ✗ ${e}`);
        if (result.lessons && result.lessons.length > 0) {
            console.log("\n== lesson candidates ==");
            for (const l of result.lessons) {
                console.log(`   💡 ${l.kind}: "${l.signature}" seen in ${l.sessions} sessions (${l.pointer})`);
            }
        }
        if (pointers.length > 0) {
            console.log("\n== pointer re-verification ==");
            for (const p of pointers) {
                console.log(`   ⚠️ ${p.file} — source ${p.source} is ${p.issue === "source-missing" ? "gone" : "newer"}; re-verify`);
            }
        }
        console.log(`\n${failed ? "✗ problems found" : "✓ all healthy"}`);
    }
    // 5. Exit 1 on any wiring failure, audit problem, or migration error.
    return failed ? 1 : 0;
}
export async function runStatus() {
    const root = homeRoot();
    const parts = [];
    let healthy = 0;
    let problems = 0;
    for (const d of [existingMemoryHomeFor(process.cwd()), existingGlobalMemoryHome()]) {
        if (!d)
            continue;
        const result = auditDir(d);
        if (result) {
            for (const f of result.report.report) {
                if (f.issues.length > 0)
                    problems++;
                else
                    healthy++;
            }
            problems += result.report.indexProblems.length;
        }
    }
    for (const a of HARNESS_CHECKS.filter((x) => x.detect())) {
        const checks = a.checks({ root });
        const mcp = checkMcp(a.name, root);
        if (mcp)
            checks.push(mcp);
        parts.push(`${a.name}: ${harnessStatus(a.name, checks)}`);
    }
    console.log(`mem ${healthy}✓ ${problems}⚠${parts.length > 0 ? ` · ${parts.join(" · ")}` : ""}`);
    return 0;
}
