/**
 * Tests for the pi-cortecs provider extension.
 *
 * Run with `npm test` (or `node test.ts`). Deliberately dependency-free: Pi's host
 * packages are replaced by `test-host-stub.ts` through a resolve hook, the extension
 * factory is driven through a stub `pi`, and `fetch` is replaced with canned Cortecs
 * responses. Config tests use throwaway directories under the OS temp dir.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastStreamCall, resetStreamCall } from "./test-host-stub.ts";

const HOST_SPECIFIERS = new Set(["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai/compat"]);
const hostStubUrl = new URL("./test-host-stub.ts", import.meta.url).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (HOST_SPECIFIERS.has(specifier)) return { url: hostStubUrl, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

const { default: cortecsExtension } = await import("./index.ts");

// =============================================================================
// Hermetic sandbox: no real config.json may leak into the suite
// =============================================================================

const suiteRoot = mkdtempSync(join(tmpdir(), "pi-cortecs-suite-"));
process.env.PI_CODING_AGENT_DIR = join(suiteRoot, "agent");
mkdirSync(join(suiteRoot, "project"), { recursive: true });
process.chdir(join(suiteRoot, "project"));

// =============================================================================
// Local shapes of what the extension registers and receives
// =============================================================================

interface ModelEntry {
	id: string;
	name: string;
	type: "chat";
	provider: string;
	api: string;
	baseUrl: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	compat?: Record<string, unknown>;
}

interface Publication {
	persist?: { models: readonly ModelEntry[]; checkedAt?: number };
}

interface RefreshContext {
	allowNetwork: boolean;
	signal: AbortSignal;
	credential?: { type: string; key?: string };
	stored?: { models?: readonly unknown[]; checkedAt?: number };
	publish: (publication: Publication) => Promise<boolean>;
}

interface PayloadOptions {
	onPayload?: (payload: unknown, model: unknown) => unknown;
}

type ChatFilters = Record<string, unknown>;

interface ProviderConfig {
	name?: string;
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	models?: readonly unknown[];
	refreshModels?: (context: RefreshContext) => Promise<ModelEntry[]>;
	streamSimple?: (model: ModelEntry, context: unknown, options?: PayloadOptions) => unknown;
}

type NotifyType = "info" | "warning" | "error";
type CommandHandler = (args: string, ctx: CommandContext) => Promise<void>;

interface ProviderAuthStatus {
	configured: boolean;
	source?: string;
	label?: string;
}

interface CommandContext {
	mode?: "tui" | "rpc" | "json" | "print";
	modelRegistry: {
		refresh: () => Promise<{ aborted: boolean; errors: Map<string, Error> }>;
		getProviderAuthStatus: () => ProviderAuthStatus;
	};
	ui: {
		notify: (message: string, type?: NotifyType) => void;
		/** Present in TUI mode; the config view drives the panel through this. */
		custom?: (
			factory: (
				tui: { requestRender: () => void },
				theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
				kb: unknown,
				done: (result: unknown) => void,
			) => { handleInput?: (data: string) => void; render?: (width: number) => string[] },
		) => Promise<unknown>;
	};
}

interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

type ArgumentCompletions = (prefix: string) => CompletionItem[] | null;

interface LoadedExtension {
	providerId: string;
	config: ProviderConfig;
	refresh: NonNullable<ProviderConfig["refreshModels"]>;
	stream: NonNullable<ProviderConfig["streamSimple"]>;
	command: CommandHandler;
	complete: ArgumentCompletions;
}

// =============================================================================
// Harness
// =============================================================================

const tests: { name: string; run: () => Promise<void> }[] = [];
function test(name: string, run: () => Promise<void>) {
	tests.push({ name, run });
}

function requireValue<T>(value: T | undefined | null, message: string): T {
	if (value === undefined || value === null) throw new Error(message);
	return value;
}

function assertClose(actual: number, expected: number, message: string): void {
	assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected}, got ${actual}`);
}

function loadExtension(): LoadedExtension {
	let providerId = "";
	let config: ProviderConfig | undefined;
	let command: CommandHandler | undefined;
	let complete: ArgumentCompletions | undefined;

	const pi = {
		registerProvider: (id: string, value: ProviderConfig) => {
			providerId = id;
			config = value;
		},
		registerCommand: (
			name: string,
			definition: { handler: CommandHandler; getArgumentCompletions?: ArgumentCompletions },
		) => {
			assert.equal(name, "cortecs");
			command = definition.handler;
			complete = definition.getArgumentCompletions;
		},
	};

	// SAFETY: the extension only calls registerProvider and registerCommand during load;
	// the cast keeps this stub free of the rest of the host's ExtensionAPI surface.
	cortecsExtension(pi as unknown as Parameters<typeof cortecsExtension>[0]);

	const registered = requireValue(config, "extension did not register a provider");
	return {
		providerId,
		config: registered,
		refresh: requireValue(registered.refreshModels, "extension did not register refreshModels"),
		stream: requireValue(registered.streamSimple, "extension did not register streamSimple"),
		command: requireValue(command, "extension did not register the /cortecs command"),
		complete: requireValue(complete, "extension did not register /cortecs argument completions"),
	};
}

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return run().finally(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

interface Workspace {
	project: string;
	agent: string;
	projectConfig: string;
	globalConfig: string;
	writeConfig: (value: unknown) => void;
	writeGlobalConfig: (value: unknown) => void;
	writeRaw: (text: string) => void;
	dispose: () => void;
}

/** A throwaway project + agent directory pair for config discovery tests. */
function makeWorkspace(): Workspace {
	const root = mkdtempSync(join(tmpdir(), "pi-cortecs-"));
	const project = join(root, "project");
	const agent = join(root, "agent");
	const projectConfig = join(project, ".pi", "extensions", "pi-cortecs", "config.json");
	const globalConfig = join(agent, "extensions", "pi-cortecs", "config.json");
	mkdirSync(join(project, ".pi", "extensions", "pi-cortecs"), { recursive: true });
	mkdirSync(join(agent, "extensions", "pi-cortecs"), { recursive: true });

	return {
		project,
		agent,
		projectConfig,
		globalConfig,
		writeConfig: (value) => writeFileSync(projectConfig, JSON.stringify(value)),
		writeGlobalConfig: (value) => writeFileSync(globalConfig, JSON.stringify(value)),
		writeRaw: (text) => writeFileSync(projectConfig, text),
		dispose: () => rmSync(root, { recursive: true, force: true }),
	};
}

async function withWorkspace(workspace: Workspace, run: () => Promise<void>): Promise<void> {
	const previousCwd = process.cwd();
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	process.chdir(workspace.project);
	process.env.PI_CODING_AGENT_DIR = workspace.agent;
	try {
		await run();
	} finally {
		process.chdir(previousCwd);
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		workspace.dispose();
	}
}

interface FetchCall {
	url: string;
	authorization: string | null;
}

/** Replace fetch with canned responses keyed by URL path; restore() puts the original back. */
function stubFetch(routes: Record<string, () => unknown>): { calls: FetchCall[]; restore: () => void } {
	const original = globalThis.fetch;
	const calls: FetchCall[] = [];

	globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		const path = URL.parse(url)?.pathname ?? url;
		calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });

		const route = routes[path];
		if (!route) return new Response(JSON.stringify({ error: "unexpected path" }), { status: 404 });
		const body = route();
		if (body instanceof Response) return body;
		const status = typeof body === "object" && body !== null && "error" in body ? 401 : 200;
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	};

	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

const textModel = (overrides: Record<string, unknown> = {}) => ({
	id: "mistral-small",
	context_size: 32_000,
	max_output_tokens: 8_000,
	pricing: { input_token: 1, output_token: 2, cache_read_cost: 0.5, cache_write_cost: 1.5, currency: "USD" },
	supported_features: ["tools", "json_mode"],
	input_modalities: ["text"],
	output_modalities: ["text"],
	...overrides,
});

function refreshContext(overrides: Partial<RefreshContext> = {}): RefreshContext {
	return {
		allowNetwork: true,
		signal: AbortSignal.timeout(10_000),
		credential: undefined,
		stored: undefined,
		publish: async () => true,
		...overrides,
	};
}

function capturePublish(): { publications: Publication[]; publish: RefreshContext["publish"] } {
	const publications: Publication[] = [];
	return {
		publications,
		publish: async (publication) => {
			publications.push(publication);
			return true;
		},
	};
}

async function statusOf(
	command: CommandHandler,
	auth: ProviderAuthStatus = { configured: true, source: "stored" },
): Promise<{ message: string; type?: NotifyType }> {
	const [result] = await runCommand(command, "", auth);
	if (!result) throw new Error("command did not notify");
	return result;
}

/** Drive the /cortecs command with `args` and collect everything it notifies. */
async function runCommand(
	command: CommandHandler,
	args: string,
	auth: ProviderAuthStatus = { configured: true, source: "stored" },
): Promise<{ message: string; type?: NotifyType }[]> {
	const notifications: { message: string; type?: NotifyType }[] = [];
	const ctx: CommandContext = {
		modelRegistry: {
			refresh: async () => ({ aborted: false, errors: new Map<string, Error>() }),
			getProviderAuthStatus: () => auth,
		},
		ui: {
			notify: (message, type) => {
				notifications.push({ message, type });
			},
		},
	};

	await command(args, ctx);
	return notifications;
}

/** Run a payload through the onPayload hook the extension installs for chat requests. */
async function chatBody(stream: LoadedExtension["stream"], model: ModelEntry, payload: ChatFilters): Promise<unknown> {
	resetStreamCall();
	stream(model, {}, { onPayload: (body) => ({ ...(body as ChatFilters), temperature: 0 }) });
	const call = requireValue(lastStreamCall(), "streamSimple did not delegate to the completions API");
	const onPayload = requireValue(call.options?.onPayload, "onPayload hook was not installed");
	return onPayload(payload, model);
}

// =============================================================================
// Provider and catalog
// =============================================================================

test("registers the cortecs provider", async () => {
	const { providerId, config, stream, command } = loadExtension();
	assert.equal(providerId, "cortecs");
	assert.equal(config.name, "Cortecs");
	assert.equal(config.baseUrl, "https://api.cortecs.ai/v1");
	assert.equal(config.api, "openai-completions");
	assert.equal(config.apiKey, "$CORTECS_API_KEY");
	assert.deepEqual(config.models, []);
	assert.equal(typeof stream, "function");
	assert.equal(typeof command, "function");
});

test("reports an empty catalog instead of an empty table", async () => {
	// Must run before any refresh: the catalog is module state shared by the suite.
	const { command } = loadExtension();
	const [notification] = await runCommand(command, "models");
	assert.equal(notification?.type, "info");
	assert.match(requireValue(notification, "no notification").message, /no models yet/);
});

test("maps /models into chat models", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({
		"/v1/models": () => ({
			data: [
				textModel(),
				textModel({
					id: "vision-model",
					input_modalities: ["text", "image", "file"],
					supported_features: ["tools", "reasoning"],
				}),
				textModel({ id: "embedding-model", output_modalities: ["embeddings"] }),
			],
		}),
	});

	try {
		const models = await refresh(refreshContext({ credential: { type: "api_key", key: "inference-key" } }));
		assert.equal(stub.calls.length, 1, "the catalog needs a single request");
		assert.match(stub.calls[0]?.url ?? "", /\/v1\/models\?currency=USD$/);
		assert.equal(stub.calls[0]?.authorization, "Bearer inference-key");
		assert.deepEqual(
			models.map((model) => model.id),
			["mistral-small", "vision-model"],
			"models without text output must be skipped",
		);

		const small = requireValue(models[0], "missing mistral-small");
		const vision = requireValue(models[1], "missing vision-model");
		assert.deepEqual(small.input, ["text"]);
		assert.deepEqual(vision.input, ["text", "image"]);
		assert.equal(small.reasoning, false);
		assert.equal(vision.reasoning, true);
		// Default routing fee is 3.5% and VAT defaults to 0, so every reference price scales by 1.035.
		assertClose(small.cost.input, 1 * 1.035, "input cost");
		assertClose(small.cost.output, 2 * 1.035, "output cost");
		assertClose(small.cost.cacheRead, 0.5 * 1.035, "cache read cost");
		assertClose(small.cost.cacheWrite, 1.5 * 1.035, "cache write cost");
		assert.equal(small.contextWindow, 32_000);
		assert.equal(small.maxTokens, 8_000);
		assert.equal(small.provider, "cortecs");
		assert.equal(small.type, "chat");
		assert.equal(small.baseUrl, "https://api.cortecs.ai/v1");
		assert.deepEqual(small.compat, {
			supportsDeveloperRole: false,
			supportsStore: false,
			supportsReasoningEffort: false,
			maxTokensField: "max_tokens",
		});
	} finally {
		stub.restore();
	}
});

test("prettifies model names", async () => {
	const { refresh } = loadExtension();
	// One case per rule: dotted version, hyphenated letter version, size, active params,
	// glued brand version, noise and release codes.
	const expected = new Map([
		["claude-opus4-5", "Claude Opus 4.5"],
		["claude-4-5-sonnet", "Claude 4.5 Sonnet"],
		["gpt-4o", "GPT-4o"],
		["gpt-4.1-mini", "GPT 4.1 Mini"],
		["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
		["gemma-4-26b-a4b-it", "Gemma 4 26B A4B"],
		["kimi-k2.6", "Kimi K2.6"],
		["minimax-m2.1", "MiniMax M2.1"],
		["qwen3.8-2.4t-a95b", "Qwen3.8 2.4T A95B"],
		["qwen3guard-gen-0.6b", "Qwen3Guard Gen 0.6B"],
		["mistral-small-3.2-24b-instruct-2506", "Mistral Small 3.2 24B"],
		["mixtral-8x7B-instruct-v0.1", "Mixtral 8x7B v0.1"],
		["llama-3.3-70b-instruct", "Llama 3.3 70B"],
		["deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
		["codestral-2508", "Codestral"],
	]);
	const stub = stubFetch({
		"/v1/models": () => ({ data: [...expected.keys()].map((id) => textModel({ id })) }),
	});
	try {
		const models = await refresh(refreshContext());
		assert.equal(models.length, expected.size);
		for (const model of models) {
			assert.equal(model.name, expected.get(model.id), `${model.id} must prettify`);
			assert.equal(model.id, model.id.trim(), "the id must stay the wire value");
		}
	} finally {
		stub.restore();
	}
});

test("keeps the raw id when a token cannot be classified", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({
		"/v1/models": () => ({ data: [textModel({ id: "qwen3guard2-xyz-9z" }), textModel({ id: "foo-2-big" })] }),
	});
	try {
		const models = await refresh(refreshContext());
		const named = new Map(models.map((model) => [model.id, model.name]));
		assert.equal(named.get("qwen3guard2-xyz-9z"), "qwen3guard2-xyz-9z", "an unparseable token keeps the id");
		// An unrecognised *word* is still readable: only unparseable shapes fall back.
		assert.equal(named.get("foo-2-big"), "Foo 2 Big");
	} finally {
		stub.restore();
	}
});

test("keeps release codes when names would collide", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({
		"/v1/models": () => ({
			data: [textModel({ id: "mistral-small-2503" }), textModel({ id: "mistral-small-2603" })],
		}),
	});
	try {
		const models = await refresh(refreshContext());
		assert.deepEqual(
			models.map((model) => model.name),
			["Mistral Small (2503)", "Mistral Small (2603)"],
			"twin ids must not share a display name",
		);
	} finally {
		stub.restore();
	}
});

test("re-prettifies a catalog persisted with raw ids", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({});
	try {
		const models = await refresh(
			refreshContext({
				allowNetwork: false,
				stored: {
					checkedAt: 1_700_000_000_000,
					models: [
						{
							id: "claude-opus4-5",
							name: "claude-opus4-5",
							type: "chat",
							provider: "cortecs",
							api: "openai-completions",
							baseUrl: "https://api.cortecs.ai/v1",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 8192,
						},
					],
				},
			}),
		);
		assert.equal(stub.calls.length, 0, "offline restore must not fetch");
		assert.equal(requireValue(models[0], "missing restored model").name, "Claude Opus 4.5");
	} finally {
		stub.restore();
	}
});

test("lists display names beside ids for /cortecs models", async () => {
	const { refresh, command } = loadExtension();
	const stub = stubFetch({
		"/v1/models": () => ({ data: [textModel({ id: "claude-opus4-5" }), textModel({ id: "gpt-4o" })] }),
	});
	try {
		await refresh(refreshContext());
		const before = stub.calls.length;
		const notifications = await runCommand(command, "models");
		const message = requireValue(notifications[0], "no notification").message;
		assert.equal(stub.calls.length, before, "/cortecs models must not refresh");
		assert.match(message, /^Cortecs: 2 models\n/);
		assert.match(message, /Claude Opus 4\.5 {2,}claude-opus4-5/);
		assert.match(message, /GPT-4o {2,}gpt-4o/);
		assert.ok(message.indexOf("Claude Opus 4.5") < message.indexOf("GPT-4o"), "sorted by display name");
	} finally {
		stub.restore();
	}
});

test("completes /cortecs arguments", async () => {
	const { complete } = loadExtension();
	assert.deepEqual(
		requireValue(complete(""), "no completions for empty prefix").map((item) => item.value),
		["balance", "config", "models", "refresh"],
	);
	assert.deepEqual(
		requireValue(complete("b"), "no completions for prefix b").map((item) => item.value),
		["balance"],
	);
	assert.deepEqual(
		requireValue(complete("m"), "no completions for prefix m").map((item) => item.value),
		["models"],
	);
	assert.equal(complete("models "), null, "no completions after the argument");
	assert.equal(complete("nope"), null);
});

test("rejects an unknown /cortecs argument", async () => {
	const { command } = loadExtension();
	const [notification] = await runCommand(command, "model");
	assert.equal(notification?.type, "warning");
	assert.match(requireValue(notification, "no notification").message, /Unknown argument "model"/);
});

test("reads the management key from the env var before the key file", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		writeFileSync(join(workspace.agent, "extensions", "pi-cortecs", "management-key"), "file-key\n");
		await withEnv({ CORTECS_MANAGEMENT_API_KEY: "env-key" }, async () => {
			const { command } = loadExtension();
			const stub = stubFetch({
				"/v1/manage/balance": () => ({ current_balance: 1234.56, currency: "EUR" }),
			});
			try {
				const [notification] = await runCommand(command, "balance");
				assert.equal(notification?.type, "info");
				assert.equal(notification?.message, "Cortecs balance: 1234.56 EUR");
				assert.equal(stub.calls.length, 1);
				assert.equal(stub.calls[0]?.url, "https://api.cortecs.ai/v1/manage/balance");
				assert.equal(stub.calls[0]?.authorization, "Bearer env-key");
			} finally {
				stub.restore();
			}
		});
	});
});

test("falls back to the management key file", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		writeFileSync(join(workspace.agent, "extensions", "pi-cortecs", "management-key"), "  file-key\n");
		await withEnv({ CORTECS_MANAGEMENT_API_KEY: undefined }, async () => {
			const { command } = loadExtension();
			const stub = stubFetch({
				"/v1/manage/balance": () => ({ current_balance: 0.5, currency: "USD" }),
			});
			try {
				const [notification] = await runCommand(command, "balance");
				assert.equal(notification?.type, "info");
				assert.equal(notification?.message, "Cortecs balance: 0.5 USD");
				assert.equal(stub.calls[0]?.authorization, "Bearer file-key");
			} finally {
				stub.restore();
			}
		});
	});
});

test("reports a missing management key without making a request", async () => {
	await withEnv({ CORTECS_MANAGEMENT_API_KEY: undefined }, async () => {
		const { command } = loadExtension();
		const stub = stubFetch({});
		try {
			const [notification] = await runCommand(command, "balance");
			assert.equal(notification?.type, "error");
			assert.match(notification?.message ?? "", /No management API key.*CORTECS_MANAGEMENT_API_KEY/);
			assert.match(notification?.message ?? "", /management-key/);
			assert.equal(stub.calls.length, 0);
		} finally {
			stub.restore();
		}
	});
});

test("reports a rejected management key without echoing it", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		for (const status of [401, 403]) {
			const stub = stubFetch({
				"/v1/manage/balance": () => new Response(JSON.stringify({ error: "denied" }), { status }),
			});
			try {
				await withEnv({ CORTECS_MANAGEMENT_API_KEY: "secret-management-key" }, async () => {
					const { command } = loadExtension();
					const [notification] = await runCommand(command, "balance");
					assert.equal(notification?.type, "error");
					const message = notification?.message ?? "";
					assert.match(message, new RegExp(`rejected \\(${status}`));
					assert.match(message, /read:billing\.balance/);
					assert.doesNotMatch(message, /secret-management-key/);
				});
			} finally {
				stub.restore();
			}
		}
	});
});

test("rejects malformed balance responses", async () => {
	await withEnv({ CORTECS_MANAGEMENT_API_KEY: "management-key" }, async () => {
		const cases: { response: () => unknown; pattern: RegExp }[] = [
			{ response: () => ({ current_balance: "10", currency: "EUR" }), pattern: /unexpected balance payload/ },
			{ response: () => ({ current_balance: 10, currency: "" }), pattern: /unexpected balance payload/ },
			{
				response: () => new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
				pattern: /invalid JSON/,
			},
			{ response: () => new Response("unavailable", { status: 503 }), pattern: /failed: 503/ },
		];
		for (const { response, pattern } of cases) {
			const stub = stubFetch({ "/v1/manage/balance": response });
			try {
				const { command } = loadExtension();
				const [notification] = await runCommand(command, "balance");
				assert.equal(notification?.type, "error");
				assert.match(notification?.message ?? "", pattern);
			} finally {
				stub.restore();
			}
		}
	});
});

test("reports an unreadable management key file", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		mkdirSync(join(workspace.agent, "extensions", "pi-cortecs", "management-key"));
		await withEnv({ CORTECS_MANAGEMENT_API_KEY: undefined }, async () => {
			const { command } = loadExtension();
			const [notification] = await runCommand(command, "balance");
			assert.equal(notification?.type, "error");
			assert.match(notification?.message ?? "", /Management API key: cannot read/);
		});
	});
});

test("keeps the management key off catalog requests", async () => {
	await withEnv({ CORTECS_MANAGEMENT_API_KEY: "management-key" }, async () => {
		const { refresh, command } = loadExtension();
		const stub = stubFetch({
			"/v1/models": () => ({ data: [textModel()] }),
			"/v1/manage/balance": () => ({ current_balance: 1, currency: "USD" }),
		});
		try {
			await refresh(refreshContext({ credential: { type: "api_key", key: "inference-key" } }));
			const [notification] = await runCommand(command, "balance");
			assert.equal(notification?.type, "info");
			assert.deepEqual(
				stub.calls.map((call) => [new URL(call.url).pathname, call.authorization]),
				[
					["/v1/models", "Bearer inference-key"],
					["/v1/manage/balance", "Bearer management-key"],
				],
			);
		} finally {
			stub.restore();
		}
	});
});

test("clamps the reported output limit", async () => {
	await withEnv({ CORTECS_MAX_OUTPUT_TOKENS: "8192" }, async () => {
		const { refresh } = loadExtension();
		const stub = stubFetch({
			"/v1/models": () => ({ data: [textModel({ context_size: 1_048_000, max_output_tokens: 1_048_000 })] }),
		});
		try {
			const models = await refresh(refreshContext());
			const model = requireValue(models[0], "missing model");
			assert.equal(model.contextWindow, 1_048_000);
			assert.equal(model.maxTokens, 8192);
		} finally {
			stub.restore();
		}
	});
});

test("persists the discovered catalog", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
	const capture = capturePublish();
	try {
		await refresh(refreshContext({ publish: capture.publish }));
		const persisted = requireValue(
			requireValue(capture.publications[0], "no publication").persist,
			"no persisted catalog",
		);
		assert.equal(persisted.models.length, 1);
		assert.equal(typeof persisted.checkedAt, "number");
	} finally {
		stub.restore();
	}
});

test("restores the persisted catalog offline", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({
		"/v1/models": () => ({
			data: [
				textModel({
					id: "restored-model",
					context_size: 4096,
					max_output_tokens: 1024,
					pricing: { input_token: 3, output_token: 4 },
				}),
			],
		}),
	});
	let publication: Publication | undefined;
	try {
		await refresh(
			refreshContext({
				publish: async (value) => {
					publication = value;
					return true;
				},
			}),
		);
	} finally {
		stub.restore();
	}
	assert.ok(publication?.persist, "no persisted catalog");
	const persistedModels = requireValue(publication, "no publication").persist?.models ?? [];

	const offline = stubFetch({});
	try {
		const models = await refresh(
			refreshContext({ allowNetwork: false, stored: { models: persistedModels, checkedAt: 1_700_000_000_000 } }),
		);
		assert.equal(offline.calls.length, 0, "offline restore must not fetch");
		const model = requireValue(models[0], "missing restored model");
		assert.equal(model.id, "restored-model");
		assert.equal(model.provider, "cortecs");
		assert.equal(model.api, "openai-completions");
		assert.equal(model.baseUrl, "https://api.cortecs.ai/v1");
	} finally {
		offline.restore();
	}
});

test("keeps the catalog when a refresh is aborted", async () => {
	const { refresh } = loadExtension();
	const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
	try {
		const before = await refresh(refreshContext());
		const controller = new AbortController();
		controller.abort();
		const after = await refresh(refreshContext({ signal: controller.signal }));
		assert.equal(after.length, before.length);
	} finally {
		stub.restore();
	}
});

// =============================================================================
// Status
// =============================================================================

test("reports a stored login as the inference key source", async () => {
	const { command } = loadExtension();
	const status = await statusOf(command, { configured: true, source: "stored" });
	assert.equal(status.type, "info");
	assert.match(status.message, /Cortecs: \d+ models/);
	assert.match(status.message, /Inference key: stored login \(auth\.json\)/);
	assert.doesNotMatch(status.message, /\/login/);
});

test("reports an environment key without leaking it", async () => {
	await withEnv({ CORTECS_API_KEY: "secret-inference-key" }, async () => {
		const { command } = loadExtension();
		const status = await statusOf(command, { configured: true, source: "environment", label: "configured API key" });
		assert.match(status.message, /Inference key: configured API key/);
		assert.doesNotMatch(status.message, /secret-inference-key/);
	});
});

test("points at /login when no credential exists", async () => {
	const { command } = loadExtension();
	const status = await statusOf(command, { configured: false });
	assert.match(status.message, /Inference key: none \(set \$CORTECS_API_KEY or run \/login cortecs\)/);
});

// =============================================================================
// config.json (runs last: these tests leave filters and errors in module state)
// =============================================================================

test("applies config filters to the catalog query and chat bodies", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeConfig({
			eu_native: true,
			allow_zero_data_retention: true,
			allowed_providers: ["nebius", "google"],
			quantizations: ["fp8"],
		});
		const { stream, refresh } = loadExtension();
		const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
		try {
			const models = await refresh(refreshContext());
			const url = new URL(requireValue(stub.calls[0], "no request").url);
			assert.equal(url.searchParams.get("currency"), "USD");
			assert.equal(url.searchParams.get("eu_native"), "true");
			assert.equal(url.searchParams.get("allow_zero_data_retention"), "true");
			assert.deepEqual(url.searchParams.getAll("allowed_providers"), ["nebius", "google"]);
			assert.deepEqual(url.searchParams.getAll("quantizations"), ["fp8"]);

			const model = requireValue(models[0], "no model");
			assert.deepEqual(await chatBody(stream, model, { model: model.id, messages: [] }), {
				model: model.id,
				messages: [],
				temperature: 0,
				eu_native: true,
				allow_zero_data_retention: true,
				allowed_providers: ["nebius", "google"],
				quantizations: ["fp8"],
			});
		} finally {
			stub.restore();
		}
	});
});

test("config currency overrides the environment", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeConfig({ currency: "EUR" });
		await withEnv({ CORTECS_CURRENCY: "USD" }, async () => {
			const { refresh } = loadExtension();
			const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
			try {
				await refresh(refreshContext());
				const url = new URL(requireValue(stub.calls[0], "no request").url);
				assert.equal(url.searchParams.get("currency"), "EUR");
			} finally {
				stub.restore();
			}
		});
	});
});

test("scales catalog costs by routing fee and VAT", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeConfig({ routing_fee_percent: 3.5, vat_percent: 23 });
		const { refresh, command } = loadExtension();
		const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
		try {
			const models = await refresh(refreshContext());
			const model = requireValue(models[0], "missing model");
			const multiplier = 1.035 * 1.23;
			assertClose(model.cost.input, 1 * multiplier, "input cost");
			assertClose(model.cost.output, 2 * multiplier, "output cost");
			assertClose(model.cost.cacheRead, 0.5 * multiplier, "cache read cost");
			assertClose(model.cost.cacheWrite, 1.5 * multiplier, "cache write cost");

			const status = await statusOf(command);
			assert.match(status.message, /Cost adjustment: routing fee 3\.5%, VAT 23% \(\u00d71\.27305\)/);
		} finally {
			stub.restore();
		}
	});
});

test("rejects invalid cost adjustment percentages", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		for (const bad of [{ routing_fee_percent: -1 }, { vat_percent: "23" }]) {
			workspace.writeConfig(bad);
			const { refresh } = loadExtension();
			const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
			try {
				await assert.rejects(() => refresh(refreshContext()), /must be a non-negative number/);
				assert.equal(stub.calls.length, 0, "must not fetch with an invalid config");
			} finally {
				stub.restore();
			}
		}
	});
});

test("falls back to the agent-directory config", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ eu_native: true });
		const { refresh } = loadExtension();
		const stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
		try {
			await refresh(refreshContext());
			const url = new URL(requireValue(stub.calls[0], "no request").url);
			assert.equal(url.searchParams.get("eu_native"), "true");
		} finally {
			stub.restore();
		}
	});
});

test("rejects an invalid config and keeps the last good filters", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeConfig({ eu_native: true });
		const { refresh, command } = loadExtension();
		let stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
		try {
			await refresh(refreshContext());
		} finally {
			stub.restore();
		}

		workspace.writeConfig({ eu_native: "yes", bogus: 1 });
		stub = stubFetch({ "/v1/models": () => ({ data: [textModel()] }) });
		try {
			await assert.rejects(() => refresh(refreshContext()), /config\.json:/);
			assert.equal(stub.calls.length, 0, "must not fetch with an invalid config");

			const status = await statusOf(command);
			assert.equal(status.type, "warning");
			assert.match(status.message, /Config error: .*unknown key "bogus"/);
			assert.match(status.message, /"eu_native" must be a boolean/);
			assert.match(status.message, /Filters: eu_native=true/, "last good filters are kept");
		} finally {
			stub.restore();
		}
	});
});

test("reports invalid JSON", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeRaw("{ nope");
		const { refresh, command } = loadExtension();
		const stub = stubFetch({});
		try {
			await assert.rejects(() => refresh(refreshContext()), /invalid JSON/);
			assert.equal(stub.calls.length, 0);
			const status = await statusOf(command);
			assert.match(status.message, /Config error: .*invalid JSON/);
		} finally {
			stub.restore();
		}
	});
});

// =============================================================================
// Config view (/cortecs config)
// =============================================================================

/** A theme stub: decoration only, identity keeps assertions readable. */
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

interface Panel {
	/** The component the panel rendered, so a test can drive its keys. */
	component: { handleInput?: (data: string) => void; render?: (width: number) => string[] };
	/** Resolves when the panel closes. */
	done: Promise<unknown>;
}

/**
 * Drive `/cortecs config` with a simulated terminal: open the panel, let the test press
 * keys through `drive`, then return once the panel has closed.
 */
async function runConfigView(
	command: CommandHandler,
	drive: (panel: Panel) => Promise<void>,
	options: { mode?: CommandContext["mode"]; refreshErrors?: Map<string, Error> } = {},
): Promise<{ notifications: { message: string; type?: NotifyType }[]; opened: boolean; refreshes: number }> {
	const notifications: { message: string; type?: NotifyType }[] = [];
	let opened = false;
	let refreshes = 0;

	const ctx: CommandContext = {
		mode: options.mode ?? "tui",
		modelRegistry: {
			refresh: async () => {
				refreshes++;
				return { aborted: false, errors: options.refreshErrors ?? new Map<string, Error>() };
			},
			getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
		},
		ui: {
			notify: (message, type) => {
				notifications.push({ message, type });
			},
			custom: (factory) => {
				opened = true;
				// Each open gets its own promise, so the loop in openConfigView can reopen the
				// panel after a refresh failure and be driven again.
				let close: ((value: unknown) => void) | undefined;
				const done = new Promise<unknown>((resolve) => {
					close = resolve;
				});
				const component = factory(
					{ requestRender: (): void => undefined },
					plainTheme,
					undefined,
					(result: unknown): void => close?.(result),
				);
				// Drive the panel as it opens, then let the command continue.
				void drive({ component, done });
				return done;
			},
		},
	};

	await command("config", ctx);
	return { notifications, opened, refreshes };
}

test("opens the config panel with human labels and raw keys", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ eu_native: true, quantizations: ["fp8"] });
		const { command } = loadExtension();

		const { opened, notifications } = await runConfigView(command, async (panel) => {
			const lines = (panel.component.render?.(80) ?? []).join("\n");
			// Labels are human-readable; the focused row's hint carries the JSON key and meaning.
			assert.match(lines, /EU-only providers/);
			assert.match(lines, /Quantizations/);
			assert.match(lines, /currency \u2014 Pricing currency requested from \/models/);
			// Values render as display words, not raw JSON.
			assert.match(lines, /EU-only providers\s+on/);
			assert.match(lines, /Quantizations\s+fp8/);
			assert.match(lines, /Editing user config:/, "the panel opens on the user config by default");
			assert.match(
				lines,
				/to change · .* to cancel · s to save · g switch scope/,
				"save and scope hints sit inline with the list's own hint line",
			);
			// Escape closes the panel without saving.
			panel.component.handleInput?.("\u001b");
		});

		assert.equal(opened, true, "the panel should open in TUI mode");
		assert.deepEqual(notifications, [], "cancelling notifies nothing and writes nothing");
		assert.deepEqual(
			JSON.parse(readFileSync(workspace.globalConfig, "utf8")),
			{ eu_native: true, quantizations: ["fp8"] },
			"cancelling leaves the file untouched",
		);
	});
});

test("saving writes the JSON key and refreshes the catalog", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ currency: "EUR", eu_native: true });
		const { command } = loadExtension();

		const { notifications, refreshes } = await runConfigView(command, async (panel) => {
			// Rows are currency, routing_fee_percent, vat_percent, eu_native: move down to
			// eu_native and toggle it once from `on` to `off` (writes JSON false, not a display word).
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\r");
			panel.component.handleInput?.("s");
		});

		const saved = JSON.parse(readFileSync(workspace.globalConfig, "utf8")) as Record<string, unknown>;
		assert.equal(saved.eu_native, false, "the on/off display word is written as a JSON boolean");
		assert.equal(saved.currency, "EUR", "untouched keys are preserved");
		assert.equal(existsSync(workspace.projectConfig), false, "saving defaults to the user config");
		assert.equal(refreshes, 1, "saving triggers exactly one catalog refresh");
		assert.match(notifications.at(-1)?.message ?? "", /config saved and catalog refreshed/);
	});
});

test("edits a text key through its input submenu and saves it", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ currency: "USD" });
		const { command } = loadExtension();

		const { refreshes } = await runConfigView(command, async (panel) => {
			// Enter opens the currency input seeded with USD. The cursor starts at the end of the
			// seeded value, so backspace clears it before typing the new currency. The leading
			// G also proves the scope toggle key is typed as text while the submenu is open.
			panel.component.handleInput?.("\r");
			panel.component.handleInput?.("\u007f");
			panel.component.handleInput?.("\u007f");
			panel.component.handleInput?.("\u007f");
			panel.component.handleInput?.("G");
			panel.component.handleInput?.("B");
			panel.component.handleInput?.("P");
			panel.component.handleInput?.("\r");
			panel.component.handleInput?.("s");
		});

		const saved = JSON.parse(readFileSync(workspace.globalConfig, "utf8")) as Record<string, unknown>;
		assert.equal(saved.currency, "GBP", "the typed value is written under the JSON key");
		assert.equal(refreshes, 1);
	});
});

test("edits percentage keys through the panel", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ routing_fee_percent: 3.5 });
		const { command } = loadExtension();

		const { refreshes } = await runConfigView(command, async (panel) => {
			// Row 1: routing_fee_percent seeded with 3.5 -> clear and type 4.
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\r");
			for (let i = 0; i < 3; i++) panel.component.handleInput?.("\u007f");
			panel.component.handleInput?.("4");
			panel.component.handleInput?.("\r");
			// Row 2: vat_percent seeded with unset -> clear and type 23.
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\r");
			for (let i = 0; i < 5; i++) panel.component.handleInput?.("\u007f");
			panel.component.handleInput?.("2");
			panel.component.handleInput?.("3");
			panel.component.handleInput?.("\r");
			panel.component.handleInput?.("s");
		});

		const saved = JSON.parse(readFileSync(workspace.globalConfig, "utf8")) as Record<string, unknown>;
		assert.equal(saved.routing_fee_percent, 4);
		assert.equal(saved.vat_percent, 23);
		assert.equal(refreshes, 1);
	});
});

test("refuses to save an invalid percentage from the panel", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ routing_fee_percent: 3.5 });
		const { command } = loadExtension();

		const { notifications, refreshes } = await runConfigView(command, async (panel) => {
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\r");
			for (let i = 0; i < 3; i++) panel.component.handleInput?.("\u007f");
			panel.component.handleInput?.("-");
			panel.component.handleInput?.("1");
			panel.component.handleInput?.("\r");
			panel.component.handleInput?.("s");
			panel.component.handleInput?.("\u001b");
		});

		assert.equal(refreshes, 0, "an invalid save never refreshes");
		assert.ok(
			notifications.some((note) => note.type === "error" && note.message.includes("non-negative number")),
			"the invalid percentage is reported",
		);
		assert.deepEqual(JSON.parse(readFileSync(workspace.globalConfig, "utf8")), { routing_fee_percent: 3.5 });
	});
});

test("switches the panel to the project config and saves there", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ currency: "USD" });
		workspace.writeConfig({ eu_native: true });
		const { command } = loadExtension();

		const { refreshes } = await runConfigView(command, async (panel) => {
			assert.match((panel.component.render?.(80) ?? []).join("\n"), /Editing user config:/);
			panel.component.handleInput?.("g");
			const lines = (panel.component.render?.(80) ?? []).join("\n");
			assert.match(lines, /Editing project config:/);
			assert.match(lines, /EU-only providers\s+on/, "the project file's values load on switch");
			// Move past currency, routing_fee_percent and vat_percent to eu_native.
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\r");
			panel.component.handleInput?.("s");
		});

		assert.deepEqual(JSON.parse(readFileSync(workspace.projectConfig, "utf8")), { eu_native: false });
		assert.deepEqual(JSON.parse(readFileSync(workspace.globalConfig, "utf8")), { currency: "USD" });
		assert.equal(refreshes, 1);
	});
});

test("marks unsaved changes and reloads the target config on scope switch", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeGlobalConfig({ currency: "USD" });
		workspace.writeConfig({ eu_native: true });
		const { command } = loadExtension();

		await runConfigView(command, async (panel) => {
			const render = (): string => (panel.component.render?.(80) ?? []).join("\n");
			assert.doesNotMatch(render(), /Cortecs config \*/, "clean values carry no marker");
			// Move to eu_native (row 3) and toggle unset -> on so the user config has an unsaved edit.
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\u001b[B");
			panel.component.handleInput?.("\r");
			const dirty = render();
			assert.match(dirty, /Cortecs config \*/, "the title is marked when any value is dirty");
			assert.match(dirty, /EU-only providers \*/, "the changed row is marked");

			panel.component.handleInput?.("g");
			const project = render();
			assert.match(project, /Editing project config:/);
			assert.match(project, /EU-only providers\s+on/, "the project values load");
			assert.doesNotMatch(project, /\*/, "a fresh scope starts clean");

			panel.component.handleInput?.("g");
			const user = render();
			assert.match(user, /Editing user config:/);
			assert.match(user, /EU-only providers\s+unset/, "the user file is re-read, discarding the in-memory edit");
			assert.doesNotMatch(user, /\*/);
			panel.component.handleInput?.("\u001b");
		});
	});
});

test("refuses to edit a broken target config", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeConfig({ eu_native: true });
		workspace.writeGlobalConfig({ bogus: 1 });
		const { command } = loadExtension();

		const { opened, notifications } = await runConfigView(command, async () => {
			return;
		});

		assert.equal(opened, false, "a broken user config is reported rather than opened");
		assert.match(notifications[0]?.message ?? "", /unknown key "bogus"/);
	});
});

test("keeps the panel open and reports a refresh failure", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		const { command } = loadExtension();
		const failures = new Map<string, Error>([["cortecs", new Error("network down")]]);
		let passes = 0;

		const { notifications, refreshes } = await runConfigView(
			command,
			async (panel) => {
				// First pass: save. The refresh then fails, so the loop reopens the panel.
				// Second pass: escape, which cancels.
				panel.component.handleInput?.(passes++ === 0 ? "s" : "\u001b");
			},
			{ refreshErrors: failures },
		);

		assert.equal(refreshes, 1, "the save was attempted once");
		assert.ok(
			notifications.some((note) => /refresh failed.*network down/.test(note.message)),
			"the refresh error is surfaced",
		);
		assert.ok(
			notifications.some((note) => note.type === "error"),
			"the refresh error is reported as an error",
		);
	});
});

test("refuses to open the panel on a broken config", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		workspace.writeConfig({ bogus: 1 });
		const { command } = loadExtension();

		const { opened, notifications } = await runConfigView(command, async () => {
			return;
		});

		assert.equal(opened, false, "must not open over a file it would have to discard");
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]?.type, "error");
		assert.match(notifications[0]?.message ?? "", /unknown key "bogus"/);
	});
});

test("tells a non-TUI session to edit the file instead", async () => {
	const workspace = makeWorkspace();
	await withWorkspace(workspace, async () => {
		const { command } = loadExtension();
		const { opened, notifications } = await runConfigView(
			command,
			async () => {
				return;
			},
			{ mode: "print" },
		);

		assert.equal(opened, false);
		assert.equal(notifications[0]?.type, "warning");
		assert.match(notifications[0]?.message ?? "", /needs TUI mode/);
	});
});

// =============================================================================
// Runner
// =============================================================================

let failures = 0;
for (const { name, run } of tests) {
	try {
		await run();
		console.log(`ok   ${name}`);
	} catch (error) {
		failures++;
		console.error(`FAIL ${name}`);
		console.error(`     ${error instanceof Error ? error.message.split("\n").join("\n     ") : String(error)}`);
	}
}

rmSync(suiteRoot, { recursive: true, force: true });

if (failures > 0) {
	console.error(`\n${failures} of ${tests.length} tests failed`);
	process.exit(1);
}
console.log(`\n${tests.length} tests passed`);
