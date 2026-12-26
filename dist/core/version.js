import { readFileSync } from "node:fs";
const FALLBACK_VERSION = "0.4.0";
let cachedVersion = null;
/** Read package version from package.json (cached, fallback "0.4.0"). */
export function packageVersion() {
    if (cachedVersion !== null)
        return cachedVersion;
    for (const rel of ["../../package.json", "../package.json"]) {
        try {
            const raw = readFileSync(new URL(rel, import.meta.url), "utf-8");
            const parsed = JSON.parse(raw);
            if (typeof parsed.version === "string" && parsed.version.trim()) {
                cachedVersion = parsed.version.trim();
                return cachedVersion;
            }
        }
        catch {
            // try next candidate
        }
    }
    cachedVersion = FALLBACK_VERSION;
    return cachedVersion;
}
