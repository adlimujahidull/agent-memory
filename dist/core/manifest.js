import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./fsutil.js";
export function manifestPath(root) {
    return join(root, "install-manifest.json");
}
export function loadManifest(root) {
    const loaded = loadManifestChecked(root);
    return loaded.status === "ok" ? loaded.manifest : null;
}
export function loadManifestChecked(root) {
    const p = manifestPath(root);
    if (!existsSync(p))
        return { status: "absent" };
    try {
        return { status: "ok", manifest: JSON.parse(readFileSync(p, "utf-8")) };
    }
    catch {
        return { status: "corrupt" };
    }
}
export function saveManifest(root, m) {
    mkdirSync(root, { recursive: true });
    atomicWriteFileSync(manifestPath(root), JSON.stringify(m, null, 2) + "\n");
}
