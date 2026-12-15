/**
 * Stand-in for the host modules a Pi extension imports, used only by `test.ts`.
 *
 * `test.ts` registers a Node resolve hook that maps every `@earendil-works/*` specifier
 * here, so the suite runs without installing Pi's packages. Keep the surface minimal:
 * only what `index.ts` imports at runtime.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** Mirrors the host constant (`pkg.piConfig?.configDir || ".pi"`). */
export const CONFIG_DIR_NAME = ".pi";

/**
 * Stands in for the host's themed list styling. The real one reads the active Pi theme,
 * which does not exist in a test process; the panel only calls these to decorate text.
 */
export function getSettingsListTheme() {
	return {
		label: (text: string) => text,
		value: (text: string) => text,
		description: (text: string) => text,
		cursor: "> ",
		hint: (text: string) => text,
	};
}

/**
 * Stands in for the host's border component. The panel adds one above and below its
 * content; rendering just returns the border text so a test can assert the frame exists.
 */
export class DynamicBorder {
	private readonly color: (text: string) => string;
	constructor(color: (text: string) => string = (text) => text) {
		this.color = color;
	}
	render(width: number): string[] {
		return [this.color("\u2500".repeat(Math.max(0, width)))];
	}
	// Required by the host's Component interface; nothing cached to invalidate.
	invalidate(): void {
		return;
	}
}

/** Mirrors the host resolution: `$PI_CODING_AGENT_DIR`, else `<home>/.pi/agent`. */
export function getAgentDir(): string {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	if (configured) return configured.replace(/^~(?=\/|$)/, homedir());
	return join(homedir(), CONFIG_DIR_NAME, "agent");
}

interface StreamCall {
	model: unknown;
	context: unknown;
	options?: {
		onPayload?: (payload: unknown, model: unknown) => unknown;
		[key: string]: unknown;
	};
}

let call: StreamCall | undefined;

/** Stands in for `openAICompletionsApi()`: records the delegated call, returns a stub stream. */
export function openAICompletionsApi() {
	return {
		streamSimple(model: unknown, context: unknown, options?: StreamCall["options"]) {
			call = { model, context, options };
			return { stub: true };
		},
	};
}

export function lastStreamCall(): StreamCall | undefined {
	return call;
}

export function resetStreamCall(): void {
	call = undefined;
}
