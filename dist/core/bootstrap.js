import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./fsutil.js";
function nowTemplate(today) {
    return [
        "---",
        "name: NOW",
        'description: "Current project state digest"',
        "tags:",
        "  - type/project",
        "metadata:",
        "  node_type: memory",
        "  type: project",
        `  modified: ${today}`,
        "---",
        "",
        "# Current State",
        "",
        "(Update this digest with active work, current blockers, and next steps.)",
        "",
    ].join("\n");
}
function memoryIndexTemplate() {
    return [
        "# Memory Index",
        "",
        "Topic index for this project. Add one line per topic file.",
        "",
    ].join("\n");
}
/**
 * Idempotently scaffold a project memory home (`memoryDir`, `MEMORY.md`, `NOW.md`)
 * so `auditDir(memoryDir)` passes with 0 issues right away. Never overwrites existing files.
 */
export function bootstrapMemoryHome(memoryDir, now = new Date()) {
    mkdirSync(memoryDir, { recursive: true });
    const today = now.toISOString().slice(0, 10);
    const created = [];
    const skipped = [];
    const targets = [
        ["MEMORY.md", memoryIndexTemplate()],
        ["NOW.md", nowTemplate(today)],
    ];
    for (const [name, content] of targets) {
        const path = join(memoryDir, name);
        if (existsSync(path)) {
            skipped.push(name);
        }
        else {
            atomicWriteFileSync(path, content);
            created.push(name);
        }
    }
    return { dir: memoryDir, created, skipped };
}
