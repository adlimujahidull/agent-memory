import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./fsutil.ts";

export interface HarnessRecord {
	/** backupPath = the user's pre-install file (remove restores it); editBackups = last hand-edit backups taken on re-init. */
	files: { path: string; backupPath?: string; editBackups?: string[] }[];
	edits: { path: string; kind: "marked-block" | "json" | "copy"; backupPath?: string }[];
	/** Legacy plugins moved aside by --adopt-legacy (restored by remove); bare strings are older records with no backup. */
	deleted?: (string | { original: string; backup: string })[];
	/** ISO timestamp set by `remove` (additive; absent = still installed). */
	removedAt?: string;
}
export interface InstallManifest {
	version: 1;
	installedAt: string;
	migrations: { from: string; to: string; at: string }[];
	harnesses: Record<string, HarnessRecord>;
}

export function manifestPath(root: string): string {
	return join(root, "install-manifest.json");
}

export function loadManifest(root: string): InstallManifest | null {
	const loaded = loadManifestChecked(root);
	return loaded.status === "ok" ? loaded.manifest : null;
}

/** Distinguishes a missing manifest from one that exists but is unparseable. */
export type ManifestLoad =
	| { status: "absent" }
	| { status: "ok"; manifest: InstallManifest }
	| { status: "corrupt" };

export function loadManifestChecked(root: string): ManifestLoad {
	const p = manifestPath(root);
	if (!existsSync(p)) return { status: "absent" };
	try {
		return { status: "ok", manifest: JSON.parse(readFileSync(p, "utf-8")) as InstallManifest };
	} catch {
		return { status: "corrupt" };
	}
}

export function saveManifest(root: string, m: InstallManifest): void {
	mkdirSync(root, { recursive: true });
	atomicWriteFileSync(manifestPath(root), JSON.stringify(m, null, 2) + "\n");
}
