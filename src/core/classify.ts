/** Failure classes (spec §6). Ordered rules, first match wins. */
export type FailureClass = "infra/flaky" | "code/test" | "tool-error" | "unknown";

export interface FailureEvent {
	harness: string;
	sessionId: string;
	tool: string;
	command?: string;
	isError: boolean;
	exitCode?: number;
	outputTail: string;
	cwd: string;
	branch: string;
	ts: string;
}

const INFRA =
	/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|rate.?limit|\b429\b|\b50[234]\b|timed?\s?out|socket hang up|registry fetch|network error/i;
const CODE_TEST =
	/\bFAIL(?:ED)?\b|AssertionError|expected\b.+\b(to|received)\b|TS\d{4}|panic:|eslint|Segmentation fault/i;
const BUILD_TEST_CMD =
	/\b(npm|pnpm|yarn|bun|node)\s+(run\s+)?(test|build|lint|typecheck)\b|\bgo test\b|\bcargo test\b|\bpytest\b|\bxcodebuild\b|\bgradle(w)?\s+(test|build)\b/;

export function classify(ev: {
	isError: boolean;
	exitCode?: number;
	outputTail: string;
	command?: string;
}): FailureClass {
	const text = ev.outputTail ?? "";
	if (INFRA.test(text)) return "infra/flaky";
	if (ev.isError && ev.exitCode === undefined) return "tool-error";
	if (CODE_TEST.test(text)) return "code/test";
	if ((ev.exitCode ?? 0) !== 0 && ev.command && BUILD_TEST_CMD.test(ev.command)) return "code/test";
	return "unknown";
}

const ERRORISH = /error|failed|exception|errno|exit code/i;

/** Normalized grep key (spec §6): same text shape recall will search for in phase 2. */
export function normalizeSignature(outputTail: string): string {
	const lines = outputTail.split("\n").map((l) => l.trim()).filter(Boolean);
	// a line with no letters (a bare exit code like "0") would normalize to "#": skip it so callers fall back
	const base = lines.find((l) => ERRORISH.test(l)) ?? lines.findLast((l) => /\p{L}/u.test(l)) ?? "";
	return base
		.toLowerCase()
		// timestamps carry no recall value; drop entirely so signatures stay comparable
		.replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(:\d{2})?(\.\d+)?z?/gi, "")
		.replace(/(?:\/[\w.@~+-]+){2,}\/?/g, "<path>")
		.replace(/\b\d+\b/g, "#")
		// quoting differences are noise: 'Error: "x"' and 'Error: x' are one failure
		.replace(/["'`]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
}

const SECRET_KV = /\b(token|password|passwd|secret|api[-_]?key|authorization|auth)\b(\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_LITERAL = /\b(AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[bap]-[A-Za-z0-9-]+|sk-[A-Za-z0-9_-]{6,})\b/g;
// bare key= is env-style only; key: value must stay readable (YAML-ish), so '=' separator only
const KEY_EQ = /\bkey\b(\s*=\s*)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi;
// mid-line Authorization headers: swallow the Bearer prefix AND the credential, not just the word Bearer
const AUTH_HEADER = /\bauthorization\s*:\s*(bearer\s+)?\S+/gim;
// standalone Bearer credentials (e.g. curl logs or debug traces without an Authorization: header)
const BEARER_TOKEN = /\bbearer\s+\S+/gi;

/** Strip credential-shaped text BEFORE anything is persisted (spec §10). */
export function redact(text: string): string {
	return text
		.replace(/^\s*authorization\s*:.*$/gim, "authorization: <redacted>")
		.replace(AUTH_HEADER, "authorization: <redacted>")
		.replace(BEARER_TOKEN, "Bearer <redacted>")
		.replace(SECRET_KV, (_m, k: string, sep: string) => `${k}${sep}<redacted>`)
		.replace(KEY_EQ, (_m, sep: string) => `key${sep}<redacted>`)
		.replace(SECRET_LITERAL, "<redacted>");
}
