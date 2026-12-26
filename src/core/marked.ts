export interface Markers { begin: string; end: string }

/**
 * Central marker tag: the name inside every BEGIN/END comment marker we write
 * (markdown + TOML). Renamed from "harness-memory" in 0.2.0.
 */
export const MARKER_TAG = "agent-memory";
/** Marker tags written by older versions of this CLI; remove/re-init still recognize and excise their blocks. */
export const LEGACY_MARKER_TAGS: readonly string[] = ["harness-memory"];

export function markers(name: string, style: "hash" | "html"): Markers {
	return style === "hash"
		? { begin: `# BEGIN ${name}`, end: `# END ${name}` }
		: { begin: `<!-- BEGIN ${name} -->`, end: `<!-- END ${name} -->` };
}

/** Marker sets for a style: the current tag first, then the legacy aliases. */
export function markerSet(style: "hash" | "html"): Markers[] {
	return [markers(MARKER_TAG, style), ...LEGACY_MARKER_TAGS.map((t) => markers(t, style))];
}

/** BEGIN present without its END: a half-edited file we must refuse to touch. */
export function hasDanglingBegin(text: string, m: Markers): boolean {
	return text.includes(m.begin) && !text.includes(m.end);
}

function danglingError(m: Markers): Error {
	return new Error(
		`agent-memory: found ${m.begin} without its matching ${m.end} — the file looks half-edited. ` +
			`Refusing to modify it (a repair guess could destroy content between the markers). ` +
			`Repair the file manually, then re-run.`,
	);
}

export function hasMarkedBlock(text: string, m: Markers): boolean {
	return text.includes(m.begin) && text.includes(m.end);
}

export function upsertMarkedBlock(text: string, m: Markers, block: string): string {
	if (hasDanglingBegin(text, m)) throw danglingError(m);
	if (hasMarkedBlock(text, m)) {
		const start = text.indexOf(m.begin);
		const end = text.indexOf(m.end, start);
		if (end === -1) throw danglingError(m);
		const after = text.slice(end + m.end.length);
		return text.slice(0, start) + m.begin + "\n" + block + "\n" + m.end + after.replace(/^\n/, "");
	}
	const base = text.endsWith("\n") || text === "" ? text : text + "\n";
	return base + "\n" + m.begin + "\n" + block + "\n" + m.end + "\n";
}

export function exciseMarkedBlock(text: string, m: Markers): string {
	if (hasDanglingBegin(text, m)) throw danglingError(m);
	if (!hasMarkedBlock(text, m)) return text;
	const start = text.indexOf(m.begin);
	const end = text.indexOf(m.end, start);
	if (end === -1) return text;
	const after = text.slice(end + m.end.length).replace(/^\n/, "");
	return (text.slice(0, start).replace(/\n+$/, "\n") + after).replace(/^\n+/, "") || "";
}

/** Excise the blocks of every marker in a set (current tag first, then legacy). */
export function exciseAllMarkedBlocks(text: string, set: readonly Markers[]): string {
	let out = text;
	for (const m of set) out = exciseMarkedBlock(out, m);
	return out;
}

/** Adoption: drop the LEGACY-tag blocks only, keeping any current-tag block for upsert to replace. */
export function exciseLegacyBlocks(text: string, set: readonly Markers[]): string {
	let out = text;
	for (const m of set.slice(1)) out = exciseMarkedBlock(out, m);
	return out;
}
