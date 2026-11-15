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
