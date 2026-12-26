import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
/**
 * The node path to bake into hooks: a PATH entry that resolves to the running binary
 * (e.g. /opt/homebrew/bin/node) survives `brew upgrade`, while process.execPath is a
 * version-specific Cellar path that gets deleted.
 */
export function nodeBin() {
    try {
        const real = realpathSync(process.execPath);
        for (const dir of (process.env.PATH ?? "").split(delimiter)) {
            if (!isAbsolute(dir))
                continue;
            const candidate = join(dir, process.platform === "win32" ? "node.exe" : "node");
            try {
                if (realpathSync(candidate) === real)
                    return candidate;
            }
            catch {
                // not on this PATH entry
            }
        }
    }
    catch {
        // fall through
    }
    return process.execPath;
}
