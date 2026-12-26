/**
 * Minimal ambient types for `@earendil-works/pi-coding-agent`.
 *
 * This package is pi's own runtime — it is NOT a dependency of agent-memory
 * (pi bundles and provides it when loading extensions). The declaration below
 * covers only the surface src/harnesses/pi.ts uses, so `npm run build` works
 * in a clean checkout. If the real package is resolvable at compile time, its
 * own (richer) types take precedence and this file is ignored.
 */

declare module "@earendil-works/pi-coding-agent" {
	export interface ExtensionUIContext {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		setStatus(key: string, text: string | undefined): void;
	}

	export interface ExtensionContext {
		ui: ExtensionUIContext;
		hasUI: boolean;
		cwd: string;
		sessionManager: { getSessionId(): string };
	}

	export interface ExtensionCommandContext extends ExtensionContext {}

	export interface ExtensionToolResult {
		content: Array<{ type: string; text: string }>;
		details: Record<string, unknown>;
		isError?: boolean;
	}

	export interface ExtensionToolDefinition {
		name: string;
		label: string;
		description: string;
		parameters: unknown;
		execute(
			toolCallId: string,
			params: any,
			signal?: AbortSignal | undefined,
			onUpdate?: unknown,
			ctx?: ExtensionContext,
		): Promise<ExtensionToolResult>;
	}

	export interface ExtensionAPI {
		on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown): void;
		registerTool(tool: ExtensionToolDefinition): void;
		registerCommand(
			name: string,
			options: {
				description?: string;
				handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
			},
		): void;
	}
}
