/**
 * Cortecs provider extension for Pi.
 *
 * Registers the `cortecs` provider and discovers its catalog from Cortecs' API:
 *
 *   GET {base}/models?currency=USD   chat models, context limits and pricing
 *
 * Inference goes through `POST {base}/chat/completions` (`api: "openai-completions"`).
 *
 * Configuration, in order of precedence:
 *
 *   1. config.json, read from `<cwd>/.pi/extensions/pi-cortecs/config.json`, then
 *      `<agent dir>/extensions/pi-cortecs/config.json`. See CONFIG_KEYS below.
 *   2. Environment:
 *      CORTECS_API_KEY             inference key; `pi auth login cortecs --api-key` stores one too
 *      CORTECS_MANAGEMENT_API_KEY  management key for /cortecs balance; falls back to
 *                                  `<agent dir>/extensions/pi-cortecs/management-key`
 *      CORTECS_CURRENCY            pricing currency requested from /models (default USD)
 *      CORTECS_MAX_OUTPUT_TOKENS   ceiling applied to reported max output tokens (default 32768)
 *
 * Config filters such as `eu_native` are applied both to the /models query and to chat
 * request bodies, so the listed models and the actual routing agree.
 *
 * The catalog is persisted in Pi's model store, so it survives restarts and is available
 * offline. Interactive startup refreshes it over the network; `/cortecs refresh` forces a
 * refresh on demand and reloads config.json.
 *
 * Cortecs publishes no display name, so each model's `name` is derived from its id
 * (`claude-opus4-5` -> `Claude Opus 4.5`); `/cortecs models` lists both.
 *
 * The inference key is sent to /models so the catalog is scoped to what that key may use.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	CONFIG_DIR_NAME,
	DynamicBorder,
	getAgentDir,
	getSettingsListTheme,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ProviderConfig,
	type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	Container,
	type Component,
	Input,
	type SettingItem,
	SettingsList,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { Api, Model } from "@earendil-works/pi-ai";

// =============================================================================
// Constants
// =============================================================================

const PROVIDER_ID = "cortecs";
const PROVIDER_NAME = "Cortecs";
const BASE_URL = "https://api.cortecs.ai/v1";
const API = "openai-completions" as const;

const API_KEY_ENV = "CORTECS_API_KEY";
const MANAGEMENT_KEY_ENV = "CORTECS_MANAGEMENT_API_KEY";
const CURRENCY_ENV = "CORTECS_CURRENCY";
const MAX_OUTPUT_ENV = "CORTECS_MAX_OUTPUT_TOKENS";

/** Directory name this package uses for its own config, matching its npm name. */
const EXTENSION_NAME = "pi-cortecs";
const CONFIG_FILE = "config.json";
const MANAGEMENT_KEY_FILE = "management-key";
const BALANCE_PATH = "/manage/balance";
const BALANCE_TIMEOUT_MS = 10_000;

/** Every key config.json may contain. Unknown keys are an error, not silently ignored. */
const CONFIG_KEYS = [
	"currency",
	"routing_fee_percent",
	"vat_percent",
	"eu_native",
	"allow_zero_data_retention",
	"allowed_providers",
	"quantizations",
] as const;

/**
 * Human-readable names for the config keys, shown in `/cortecs config`. The JSON key stays
 * what is written to config.json and sent to Cortecs; the label is display only. Typed over
 * CONFIG_KEYS so a new key cannot be added without a label.
 */
const CONFIG_LABELS: Record<(typeof CONFIG_KEYS)[number], { label: string; hint: string }> = {
	currency: {
		label: "Currency",
		hint: "Pricing currency requested from /models",
	},
	routing_fee_percent: {
		label: "Routing fee %",
		hint: "Cortecs routing fee added to reference prices (default 3.5)",
	},
	vat_percent: {
		label: "VAT %",
		hint: "VAT applied to usage plus routing fee (e.g. 23 for Portugal; default 0)",
	},
	eu_native: {
		label: "EU-only providers",
		hint: "Only providers based and regulated in the EU",
	},
	allow_zero_data_retention: {
		label: "Zero data retention",
		hint: "Only providers offering zero data retention",
	},
	allowed_providers: {
		label: "Allowed providers",
		hint: "Restrict to models available on at least one listed provider",
	},
	quantizations: {
		label: "Quantizations",
		hint: "Restrict to endpoints with a matching quantization (fp8, int4, ...)",
	},
};

/** Display value for a key that is absent from config.json (the parameter is not sent). */
const UNSET_VALUE = "unset";
/** Boolean config values render as on/off but are written as true/false. */
const BOOLEAN_VALUES = [UNSET_VALUE, "on", "off"] as const;

const DEFAULT_CURRENCY = "USD";
/** Cortecs' published routing fee; applied to reference prices when config omits it. */
const DEFAULT_ROUTING_FEE_PERCENT = 3.5;
const FALLBACK_CONTEXT_WINDOW = 128_000;
const FALLBACK_MAX_OUTPUT_TOKENS = 16_384;
const DEFAULT_MAX_OUTPUT_CEILING = 32_768;

/**
 * Cortecs documents `max_tokens`, no `developer` role, no `store` field and no
 * reasoning-effort parameter on /chat/completions, so Pi must not send them.
 * `GET /models` reports the models that reason, which is why `reasoning` stays on
 * the model: Pi still parses streamed `reasoning_content`.
 */
const COMPAT: NonNullable<Model<"openai-completions">["compat"]> = {
	supportsDeveloperRole: false,
	supportsStore: false,
	supportsReasoningEffort: false,
	maxTokensField: "max_tokens",
};

// =============================================================================
// Cortecs API payloads (only the fields this extension reads)
// =============================================================================

interface CortecsPricing {
	currency?: string;
	input_token?: number;
	output_token?: number;
	cache_read_cost?: number;
	cache_write_cost?: number;
}

interface CortecsModel {
	id?: string;
	pricing?: CortecsPricing | null;
	context_size?: number | null;
	max_output_tokens?: number | null;
	input_modalities?: string[] | null;
	output_modalities?: string[] | null;
	supported_features?: string[] | null;
}

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

/**
 * Parameters of the host's refresh hook, derived from its own declaration so the signature
 * stays exact without restating it here.
 */
type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];

/** A chat model this provider owns: config plus the fields a persisted model needs. */
type ModelEntry = ChatModelConfig & {
	type: "chat";
	provider: typeof PROVIDER_ID;
	api: typeof API;
	baseUrl: string;
};

// =============================================================================
// Extension config (optional config.json)
// =============================================================================

/** Filtering and pricing options for the catalog and for chat requests. */
interface CortecsConfig {
	currency?: string;
	routing_fee_percent?: number;
	vat_percent?: number;
	eu_native?: boolean;
	allow_zero_data_retention?: boolean;
	allowed_providers?: string[];
	quantizations?: string[];
}

interface ConfigLoad {
	values: CortecsConfig;
	/** File that supplied the values, when one was found. */
	path?: string;
	error?: string;
}

/** Which config file the `/cortecs config` panel edits. */
type ConfigScope = "user" | "project";

// =============================================================================
// State (one provider instance per process)
// =============================================================================

let catalog: ModelEntry[] = [];
let refreshedAt: number | undefined;
let lastError: string | undefined;
/** Last config.json that validated. Kept when a later read fails, so filters are not dropped. */
let activeConfig: CortecsConfig = {};
let configPath: string | undefined;
let configError: string | undefined;

// =============================================================================
// Helpers
// =============================================================================

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function envText(name: string): string | undefined {
	const value = process.env[name]?.trim();
	if (!value) return undefined;
	return value;
}

function envPositiveInt(name: string, fallback: number): number {
	const value = Number(envText(name));
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

// =============================================================================
// Display names
// =============================================================================

/**
 * Cortecs publishes no display name: ids are lowercase and unpunctuated
 * (`claude-opus4-5`, `gpt-4o`, `qwen3.8-2.4t-a95b`, `mistral-small-3.2-24b-instruct-2506`).
 * This table supplies the casing a lookup cannot infer (`GPT`, `GLM`, `MiniMax`, `Qwen`).
 * A word that is missing still renders capitalized, so a new family stays readable without
 * an edit here. `glueVersion` joins a brand to its version the way that vendor writes it
 * (`Qwen3.8`, but `Gemma 3`).
 */
const NAME_WORDS: Record<string, { text: string; glueVersion?: boolean }> = {
	// Vendors and families
	claude: { text: "Claude" },
	codestral: { text: "Codestral" },
	deepseek: { text: "DeepSeek" },
	devstral: { text: "Devstral" },
	gemini: { text: "Gemini" },
	gemma: { text: "Gemma" },
	glm: { text: "GLM" },
	gpt: { text: "GPT" },
	hermes: { text: "Hermes" },
	inkling: { text: "Inkling" },
	kimi: { text: "Kimi" },
	kolibri: { text: "Kolibri" },
	llama: { text: "Llama" },
	minimax: { text: "MiniMax" },
	ministral: { text: "Ministral" },
	mistral: { text: "Mistral" },
	mixtral: { text: "Mixtral" },
	nemotron: { text: "Nemotron" },
	nova: { text: "Nova" },
	nousresearch: { text: "NousResearch" },
	nvidia: { text: "Nvidia" },
	pixtral: { text: "Pixtral" },
	qwen: { text: "Qwen", glueVersion: true },
	qwen3guard: { text: "Qwen3Guard" },
	voxtral: { text: "Voxtral" },
	// Suffixes and qualifiers
	argon: { text: "Argon" },
	astra: { text: "Astra" },
	carbon: { text: "Carbon" },
	code: { text: "Code" },
	coder: { text: "Coder" },
	flash: { text: "Flash" },
	gen: { text: "Gen" },
	guard: { text: "Guard" },
	haiku: { text: "Haiku" },
	hydrogen: { text: "Hydrogen" },
	large: { text: "Large" },
	lite: { text: "Lite" },
	luna: { text: "Luna" },
	medium: { text: "Medium" },
	mini: { text: "Mini" },
	nano: { text: "Nano" },
	next: { text: "Next" },
	opus: { text: "Opus" },
	oss: { text: "OSS" },
	pro: { text: "Pro" },
	safeguard: { text: "Safeguard" },
	small: { text: "Small" },
	sol: { text: "Sol" },
	sonnet: { text: "Sonnet" },
	terra: { text: "Terra" },
	vl: { text: "VL" },
};

/** Tokens that carry no information in a display name. */
const NAME_NOISE = new Set(["instruct", "it"]);

/**
 * One classified piece of an id token.
 *
 * `wordVersion` and `version` may absorb a following bare number (`K2` + `6` -> `K2.6`,
 * `Opus 4` + `5` -> `Opus 4.5`); `word` and `size` never do.
 */
type NameToken =
	| { kind: "word"; text: string; glue: boolean }
	| { kind: "wordVersion"; text: string }
	| { kind: "version"; text: string }
	| { kind: "suffixVersion"; text: string }
	| { kind: "num"; text: string }
	| { kind: "size"; text: string }
	| { kind: "wordNum"; word: string; version: string; glue: boolean }
	| { kind: "release"; text: string }
	| { kind: "unknown" };

interface DisplayName {
	name: string;
	/** Release codes left out of the name; put back when two models would otherwise collide. */
	dropped: string[];
}

function capitalize(word: string): string {
	return word.charAt(0).toUpperCase() + word.slice(1);
}

function classifyNameToken(token: string): NameToken {
	const lower = token.toLowerCase();

	const known = NAME_WORDS[lower];
	if (known) return { kind: "word", text: known.text, glue: known.glueVersion === true };

	// `v0.2` is a revision, `v4` a generation.
	if (/^v\d+(?:\.\d+)*$/.test(lower)) {
		const digits = lower.slice(1);
		return { kind: "version", text: `${digits.startsWith("0") ? "v" : "V"}${digits}` };
	}
	// Four bare digits are publish/release codes (2506, 1017), not versions.
	if (/^\d{4}$/.test(lower)) return { kind: "release", text: lower };
	if (/^\d+x\d+b$/.test(lower)) return { kind: "size", text: lower.replace(/b$/, "B") };
	// `a22b` is a count of active parameters.
	if (/^a\d+(?:\.\d+)?b$/.test(lower)) return { kind: "size", text: lower.toUpperCase() };
	if (/^\d+(?:\.\d+)?[bkmt]$/.test(lower)) return { kind: "size", text: lower.toUpperCase() };
	if (/^\d+(?:\.\d+)+$/.test(lower)) return { kind: "version", text: lower };
	if (/^\d+$/.test(lower)) return { kind: "num", text: lower };
	// `4o` stays lowercase and joins with a hyphen: `GPT-4o`.
	if (/^\d+[a-z]$/.test(lower)) return { kind: "suffixVersion", text: lower };
	// `k2`, `m2.1`, `k3.1` are the model's own name, not a word plus a version.
	if (/^[a-z]{1,2}\d+(?:\.\d+)*$/.test(lower)) return { kind: "wordVersion", text: lower.toUpperCase() };

	const split = /^([a-z]{2,})(\d+(?:\.\d+)*)$/.exec(lower);
	if (split) {
		const [, word = "", version = ""] = split;
		const knownWord = NAME_WORDS[word];
		return {
			kind: "wordNum",
			word: knownWord?.text ?? capitalize(word),
			version,
			glue: knownWord?.glueVersion === true,
		};
	}

	if (/^[a-z]+$/.test(lower)) return { kind: "word", text: capitalize(lower), glue: false };
	return { kind: "unknown" };
}

/**
 * Derive a display name from a Cortecs id.
 *
 * Any token the rules cannot classify returns the id unchanged: a raw id is a better
 * outcome than a confidently mangled name.
 */
function displayName(id: string): DisplayName {
	const pieces: { kind: "word" | "wordVersion" | "version" | "num" | "size"; text: string }[] = [];
	const dropped: string[] = [];

	for (const token of id.split(/[-_]/).filter(Boolean)) {
		const classified = classifyNameToken(token);

		switch (classified.kind) {
			case "unknown":
				return { name: id, dropped: [] };
			case "release":
				dropped.push(classified.text);
				break;
			case "wordNum":
				// Qwen glues: Qwen3.8. Everyone else spaces: Gemma 3.
				if (classified.glue) pieces.push({ kind: "word", text: `${classified.word}${classified.version}` });
				else pieces.push({ kind: "word", text: classified.word }, { kind: "num", text: classified.version });
				break;
			case "word":
				if (NAME_NOISE.has(token.toLowerCase())) break;
				pieces.push({ kind: "word", text: classified.text });
				break;
			case "suffixVersion": {
				// Attach to the word it qualifies: GPT + 4o -> GPT-4o.
				const previous = pieces[pieces.length - 1];
				if (previous) previous.text += `-${classified.text}`;
				else pieces.push({ kind: "word", text: classified.text });
				break;
			}
			default:
				pieces.push({ kind: classified.kind, text: classified.text });
		}
	}

	// A bare number after a version finishes it: `opus4` + `5` -> `Opus 4.5`.
	const merged: typeof pieces = [];
	for (const piece of pieces) {
		const previous = merged[merged.length - 1];
		if (piece.kind === "num" && previous && /^(num|version|wordVersion)$/.test(previous.kind)) {
			previous.text = `${previous.text}.${piece.text}`;
			previous.kind = "version";
			continue;
		}
		merged.push({ ...piece });
	}

	const name = merged.map((piece) => piece.text).join(" ");
	return name ? { name, dropped } : { name: id, dropped: [] };
}

/**
 * Replace each model's `name` with its display name. When dropping release codes would
 * make two models share a name (`mistral-small-2503` / `mistral-small-2603`), the codes
 * come back as a suffix so the catalog stays tellable apart.
 */
function withDisplayNames(entries: ModelEntry[]): ModelEntry[] {
	const derived = entries.map((entry) => displayName(entry.id));
	const counts = new Map<string, number>();
	for (const { name } of derived) counts.set(name, (counts.get(name) ?? 0) + 1);

	return entries.map((entry, index) => {
		const derivedName = derived[index] ?? { name: entry.id, dropped: [] };
		const collides = (counts.get(derivedName.name) ?? 0) > 1;
		const suffix = collides && derivedName.dropped.length > 0 ? ` (${derivedName.dropped.join("-")})` : "";
		return { ...entry, name: `${derivedName.name}${suffix}` };
	});
}

// =============================================================================
// Config file
// =============================================================================

function projectConfigPath(): string {
	return join(process.cwd(), CONFIG_DIR_NAME, "extensions", EXTENSION_NAME, CONFIG_FILE);
}

function userConfigPath(): string {
	return join(getAgentDir(), "extensions", EXTENSION_NAME, CONFIG_FILE);
}

/** Where `/cortecs balance` looks for the management key when the env var is unset. */
function managementKeyPath(): string {
	return join(getAgentDir(), "extensions", EXTENSION_NAME, MANAGEMENT_KEY_FILE);
}

interface ManagementKeyLoad {
	key?: string;
	/** Where the key came from, for diagnostics; never the key itself. */
	source?: string;
	error?: string;
}

/**
 * Resolve the management API key: `CORTECS_MANAGEMENT_API_KEY` wins, then the agent-dir
 * key file. Kept out of config.json so that file stays non-secret and committable.
 */
function readManagementKey(): ManagementKeyLoad {
	const env = envText(MANAGEMENT_KEY_ENV);
	if (env) return { key: env, source: `$${MANAGEMENT_KEY_ENV}` };

	const path = managementKeyPath();
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		return { error: `cannot read ${path}: ${errorText(error)}` };
	}

	const key = text.trim();
	return key ? { key, source: path } : {};
}

function configPathForScope(scope: ConfigScope): string {
	return scope === "user" ? userConfigPath() : projectConfigPath();
}

/**
 * Candidate config locations, most specific first: the project's
 * `.pi/extensions/pi-cortecs/config.json`, then the agent directory's equivalent.
 */
function configPaths(): string[] {
	const project = projectConfigPath();
	const user = userConfigPath();
	return project === user ? [project] : [project, user];
}

/** Validate the parsed JSON, reporting every problem instead of the first. */
function parseConfig(raw: unknown): { values: CortecsConfig; errors: string[] } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { values: {}, errors: ["expected a JSON object"] };
	}

	const record = raw as Record<string, unknown>;
	const values: CortecsConfig = {};
	const errors: string[] = [];

	for (const key of Object.keys(record)) {
		if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
			errors.push(`unknown key "${key}" (supported: ${CONFIG_KEYS.join(", ")})`);
		}
	}

	if ("currency" in record) {
		const value = record.currency;
		if (typeof value === "string" && value.trim()) values.currency = value.trim();
		else errors.push('"currency" must be a non-empty string');
	}

	for (const key of ["routing_fee_percent", "vat_percent"] as const) {
		if (!(key in record)) continue;
		const value = record[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) values[key] = value;
		else errors.push(`"${key}" must be a non-negative number`);
	}

	for (const key of ["eu_native", "allow_zero_data_retention"] as const) {
		if (!(key in record)) continue;
		const value = record[key];
		if (typeof value === "boolean") values[key] = value;
		else errors.push(`"${key}" must be a boolean`);
	}

	for (const key of ["allowed_providers", "quantizations"] as const) {
		if (!(key in record)) continue;
		const value = record[key];
		if (Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim())) {
			values[key] = value.map((item) => (item as string).trim());
		} else {
			errors.push(`"${key}" must be an array of non-empty strings`);
		}
	}

	return { values, errors };
}

/** Read and validate one config file. A missing file is not an error. */
function readConfigFile(path: string): ConfigLoad {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { values: {} };
		return { values: {}, path, error: `cannot read ${path}: ${errorText(error)}` };
	}

	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { values: {}, path, error: `${path}: invalid JSON (${errorText(error)})` };
	}

	const { values, errors } = parseConfig(raw);
	if (errors.length > 0) return { values: {}, error: `${path}: ${errors.join("; ")}` };
	return { values, path };
}

/** Read the first config file that exists. Missing files are not an error. */
function readConfig(): ConfigLoad {
	for (const path of configPaths()) {
		const loaded = readConfigFile(path);
		if (loaded.error || loaded.path) return loaded;
	}

	return { values: {} };
}

/**
 * Load config.json into module state. Returns the error, if the file is broken.
 * Called at registration (so filters work in sessions that only restore the cached
 * catalog) and again on every network refresh.
 */
function applyConfig(): string | undefined {
	const loaded = readConfig();
	configPath = loaded.path;
	configError = loaded.error;
	if (loaded.error) return loaded.error;
	activeConfig = loaded.values;
	return undefined;
}

function effectiveCurrency(config: CortecsConfig): string {
	return config.currency ?? envText(CURRENCY_ENV) ?? DEFAULT_CURRENCY;
}

/**
 * Scale Cortecs reference prices to the effective charge: the routing fee is applied to
 * usage, then VAT on the fee-bearing total. PT (23%) with the default fee gives 1.035 * 1.23.
 */
function costMultiplier(config: CortecsConfig): number {
	const fee = (config.routing_fee_percent ?? DEFAULT_ROUTING_FEE_PERCENT) / 100;
	const vat = (config.vat_percent ?? 0) / 100;
	return (1 + fee) * (1 + vat);
}

/** Query parameters for GET /models. Arrays are sent as repeated parameters. */
function catalogQuery(config: CortecsConfig): string {
	const params = new URLSearchParams({ currency: effectiveCurrency(config) });
	if (config.eu_native !== undefined) params.set("eu_native", String(config.eu_native));
	if (config.allow_zero_data_retention !== undefined) {
		params.set("allow_zero_data_retention", String(config.allow_zero_data_retention));
	}
	for (const provider of config.allowed_providers ?? []) params.append("allowed_providers", provider);
	for (const quantization of config.quantizations ?? []) params.append("quantizations", quantization);
	return params.toString();
}

/** The same filters as chat request body fields, so routing matches the listed catalog. */
function chatFilters(config: CortecsConfig): Record<string, unknown> | undefined {
	const filters: Record<string, unknown> = {};
	if (config.eu_native !== undefined) filters.eu_native = config.eu_native;
	if (config.allow_zero_data_retention !== undefined) {
		filters.allow_zero_data_retention = config.allow_zero_data_retention;
	}
	if (config.allowed_providers?.length) filters.allowed_providers = [...config.allowed_providers];
	if (config.quantizations?.length) filters.quantizations = [...config.quantizations];
	return Object.keys(filters).length > 0 ? filters : undefined;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** Prices are already per 1M tokens, matching Pi's cost units. Unknown prices stay at 0. */
function price(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function hasFeature(model: CortecsModel, feature: string): boolean {
	return Array.isArray(model.supported_features) && model.supported_features.includes(feature);
}

/** /models also returns embeddings and other non-chat models when they match the tag filter. */
function supportsTextOutput(model: CortecsModel): boolean {
	const outputs = model.output_modalities;
	return !Array.isArray(outputs) || outputs.includes("text");
}

function inputModalities(model: CortecsModel): ("text" | "image")[] {
	const declared = Array.isArray(model.input_modalities) ? model.input_modalities : [];
	return declared.includes("image") ? ["text", "image"] : ["text"];
}

function toModelEntry(model: CortecsModel, ceiling: number, multiplier: number): ModelEntry | undefined {
	const id = typeof model.id === "string" ? model.id.trim() : "";
	if (!id || !supportsTextOutput(model)) return undefined;

	const contextWindow = positiveInt(model.context_size) ?? FALLBACK_CONTEXT_WINDOW;
	const reportedMax = positiveInt(model.max_output_tokens) ?? FALLBACK_MAX_OUTPUT_TOKENS;
	const pricing = model.pricing ?? {};

	return {
		type: "chat",
		id,
		// Provisional: withDisplayNames() derives the display name once the whole catalog is known.
		name: id,
		provider: PROVIDER_ID,
		api: API,
		baseUrl: BASE_URL,
		reasoning: hasFeature(model, "reasoning"),
		input: inputModalities(model),
		cost: {
			input: price(pricing.input_token) * multiplier,
			output: price(pricing.output_token) * multiplier,
			cacheRead: price(pricing.cache_read_cost) * multiplier,
			cacheWrite: price(pricing.cache_write_cost) * multiplier,
		},
		contextWindow,
		maxTokens: Math.max(1, Math.min(reportedMax, contextWindow, ceiling)),
		compat: COMPAT,
	};
}

async function requestJson<T>(path: string, apiKey: string | undefined, signal: AbortSignal): Promise<T> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

	const response = await fetch(`${BASE_URL}${path}`, { headers, signal });
	if (!response.ok) {
		const body = (await response.text().catch(() => "")).trim().slice(0, 200);
		throw new Error(
			`GET ${BASE_URL}${path} failed: ${response.status} ${response.statusText}${body ? ` — ${body}` : ""}`,
		);
	}
	return (await response.json()) as T;
}

async function loadCatalog(apiKey: string | undefined, signal: AbortSignal): Promise<ModelEntry[]> {
	const ceiling = envPositiveInt(MAX_OUTPUT_ENV, DEFAULT_MAX_OUTPUT_CEILING);

	const payload = await requestJson<{ data?: CortecsModel[] }>(`/models?${catalogQuery(activeConfig)}`, apiKey, signal);
	const multiplier = costMultiplier(activeConfig);

	const models = Array.isArray(payload.data) ? payload.data : [];
	const entries = models
		.map((model) => toModelEntry(model, ceiling, multiplier))
		.filter((entry): entry is ModelEntry => entry !== undefined);

	return withDisplayNames(entries).sort((a, b) => a.id.localeCompare(b.id));
}

/** Models persisted by an earlier run, restored during Pi's offline refresh phase. */
function restoreStored(
	stored: Readonly<{ models?: readonly unknown[]; checkedAt?: number }> | undefined,
): ModelEntry[] {
	const models = stored?.models;
	if (!Array.isArray(models)) return [];

	const entries: ModelEntry[] = [];
	for (const raw of models) {
		if (typeof raw !== "object" || raw === null) continue;
		const candidate = raw as Partial<Model<Api>> & { type?: string };
		if (candidate.type !== undefined && candidate.type !== "chat") continue;
		if (typeof candidate.id !== "string") continue;
		if (typeof candidate.contextWindow !== "number" || typeof candidate.maxTokens !== "number") continue;
		entries.push({ ...(raw as ModelEntry), provider: PROVIDER_ID, api: API, baseUrl: BASE_URL });
	}

	if (entries.length > 0) refreshedAt ??= stored?.checkedAt;
	// Re-derive names so a catalog persisted by an earlier version is readable too.
	return withDisplayNames(entries);
}

// =============================================================================
// Model discovery
// =============================================================================

const refreshModels = async (context: RefreshContext): Promise<ModelEntry[]> => {
	const stored = restoreStored(context.stored);

	// Offline phase: restore the persisted catalog without touching the network.
	if (!context.allowNetwork) {
		if (stored.length > 0) catalog = stored;
		return catalog;
	}

	const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;

	try {
		// Reload config.json on every network refresh. A broken file keeps the last
		// known-good filters and fails the refresh instead of dropping them silently.
		const configProblem = applyConfig();
		if (configProblem) throw new Error(`config.json: ${configProblem}`);

		const entries = await loadCatalog(apiKey, context.signal);
		catalog = entries;
		refreshedAt = Date.now();
		lastError = undefined;
		await context.publish({
			persist: {
				// SAFETY: entries are complete chat models at runtime, which is what the model store reads back.
				models: entries as unknown as Model<Api>[],
				checkedAt: refreshedAt,
			},
		});
		return entries;
	} catch (error) {
		lastError = errorText(error);
		if (catalog.length === 0 && stored.length > 0) catalog = stored;
		if (context.signal.aborted) return catalog;
		// Surface the failure; the previously known catalog (if any) stays registered.
		throw error;
	}
};

// =============================================================================
// Inference
// =============================================================================

/**
 * Delegate streaming to Pi's OpenAI-completions implementation, injecting the catalog
 * filters into the request body so routing matches the models this extension lists.
 * The host only routes a provider's own models here, so the cast to the completions
 * model is guaranteed by the provider's `api`.
 */
const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (model, context, options) => {
	const api = openAICompletionsApi();
	const filters = chatFilters(activeConfig);
	const completionsModel = model as Model<typeof API>;
	if (!filters) return api.streamSimple(completionsModel, context, options);

	const onPayload = options?.onPayload;
	return api.streamSimple(completionsModel, context, {
		...options,
		onPayload: async (payload, payloadModel) => {
			const replacement = (await onPayload?.(payload, payloadModel)) ?? payload;
			return replacement && typeof replacement === "object"
				? { ...(replacement as Record<string, unknown>), ...filters }
				: replacement;
		},
	});
};

// =============================================================================
// Status
// =============================================================================

/** What `modelRegistry.getProviderAuthStatus()` reports about this provider's credential. */
interface ProviderAuthStatus {
	configured: boolean;
	source?: string;
	label?: string;
}

function describeInferenceKey(auth: ProviderAuthStatus): string {
	if (!auth.configured) {
		return `Inference key: none (set $${API_KEY_ENV} or run /login ${PROVIDER_ID})`;
	}
	switch (auth.source) {
		case "stored":
			return "Inference key: stored login (auth.json)";
		case "runtime":
			return "Inference key: runtime override";
		default:
			return `Inference key: ${auth.label ?? auth.source ?? "configured"}`;
	}
}

function describeFilters(): string {
	const filters = chatFilters(activeConfig);
	const applied = filters
		? Object.entries(filters)
				.map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`)
				.join(", ")
		: "none";
	const source = configPath ?? `no config.json (looked in ${configPaths().join(", ")})`;
	const line = `Filters: ${applied} \u2014 ${source}`;
	return configError ? `${line}\nConfig error: ${configError}` : line;
}

function describeStatus(auth: ProviderAuthStatus): string {
	const lines = [`${PROVIDER_NAME}: ${catalog.length} models (/cortecs models lists names and ids)`];
	lines.push(`Pricing currency: ${effectiveCurrency(activeConfig)}`);
	const fee = activeConfig.routing_fee_percent ?? DEFAULT_ROUTING_FEE_PERCENT;
	const vat = activeConfig.vat_percent ?? 0;
	lines.push(
		`Cost adjustment: routing fee ${fee}%, VAT ${vat}% (\u00d7${Number(costMultiplier(activeConfig).toFixed(6))})`,
	);
	lines.push(describeFilters());
	lines.push(describeInferenceKey(auth));
	if (refreshedAt) lines.push(`Last refresh: ${new Date(refreshedAt).toISOString()}`);
	if (lastError) lines.push(`Last error: ${lastError}`);
	return lines.join("\n");
}

/** `/cortecs models`: the catalog as display names next to the ids users type. */
function describeModels(): string {
	if (catalog.length === 0) {
		return `${PROVIDER_NAME}: no models yet. Run /cortecs refresh once, then try again.`;
	}

	const rows = catalog
		.map((model) => ({ id: model.id, name: model.name ?? model.id }))
		.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	const width = Math.max(...rows.map((row) => row.name.length));

	return [`${PROVIDER_NAME}: ${rows.length} models`, ...rows.map((row) => `${row.name.padEnd(width)}  ${row.id}`)].join(
		"\n",
	);
}

// =============================================================================
// Balance
// =============================================================================

/** `GET /manage/balance` response, as far as this extension reads it. */
interface CortecsBalance {
	current_balance: number;
	currency: string;
}

/** Narrow the balance payload from `unknown`; a wrong shape is a failed request, not `NaN EUR`. */
function parseBalance(raw: unknown): CortecsBalance | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	if (typeof record.current_balance !== "number" || !Number.isFinite(record.current_balance)) return undefined;
	if (typeof record.currency !== "string" || !record.currency.trim()) return undefined;
	return { current_balance: record.current_balance, currency: record.currency.trim() };
}

/**
 * Fetch the project balance with the management API key. This key is used here and nowhere
 * else: it must never be sent to /models or /chat/completions.
 */
async function fetchBalance(apiKey: string, signal: AbortSignal): Promise<CortecsBalance> {
	const url = `${BASE_URL}${BALANCE_PATH}`;
	const response = await fetch(url, {
		headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
		signal,
	});

	if (!response.ok) {
		const body = (await response.text().catch(() => "")).trim().slice(0, 200);
		if (response.status === 401 || response.status === 403) {
			throw new Error(
				`balance request was rejected (${response.status} ${response.statusText}): the management API key must be valid and have the read:billing.balance permission${body ? ` — ${body}` : ""}`,
			);
		}
		throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}${body ? ` — ${body}` : ""}`);
	}

	let raw: unknown;
	try {
		raw = (await response.json()) as unknown;
	} catch (error) {
		throw new Error(`GET ${url} returned invalid JSON (${errorText(error)})`, { cause: error });
	}

	const balance = parseBalance(raw);
	if (!balance) throw new Error(`GET ${url} returned an unexpected balance payload`);
	return balance;
}

/** `/cortecs balance`: fetch and report the project balance, display-only. */
async function showBalance(ctx: ExtensionCommandContext): Promise<void> {
	const resolved = readManagementKey();
	if (resolved.error) {
		ctx.ui.notify(`Management API key: ${resolved.error}`, "error");
		return;
	}
	if (!resolved.key) {
		ctx.ui.notify(`No management API key: set $${MANAGEMENT_KEY_ENV} or write it to ${managementKeyPath()}`, "error");
		return;
	}

	try {
		const balance = await fetchBalance(resolved.key, AbortSignal.timeout(BALANCE_TIMEOUT_MS));
		ctx.ui.notify(`${PROVIDER_NAME} balance: ${balance.current_balance} ${balance.currency}`, "info");
	} catch (error) {
		ctx.ui.notify(`${PROVIDER_NAME} balance failed: ${errorText(error)}`, "error");
	}
}

// =============================================================================
// Config view
// =============================================================================

/** How a config key is shown and edited in the panel. */
type ConfigDisplay =
	{ kind: "text"; value: string } | { kind: "boolean"; value: string } | { kind: "list"; value: string };

/** Render a config value for the panel. Unset keys omit the parameter entirely, so they read as `unset`. */
function displayValue(key: (typeof CONFIG_KEYS)[number], config: CortecsConfig): ConfigDisplay {
	switch (key) {
		case "currency":
			return { kind: "text", value: config.currency ?? UNSET_VALUE };
		case "routing_fee_percent":
		case "vat_percent": {
			const value = config[key];
			return { kind: "text", value: value === undefined ? UNSET_VALUE : String(value) };
		}
		case "eu_native":
		case "allow_zero_data_retention": {
			const value = config[key];
			return { kind: "boolean", value: value === undefined ? UNSET_VALUE : value ? "on" : "off" };
		}
		case "allowed_providers":
		case "quantizations": {
			const value = config[key];
			return { kind: "list", value: value?.length ? value.join(", ") : UNSET_VALUE };
		}
	}
}

/**
 * Fold a panel edit back into a config object, using the JSON key and type Cortecs expects.
 * Display words (`on`/`off`, `unset`) never reach the file; an empty value removes the key.
 */
function applyDisplayValue(key: (typeof CONFIG_KEYS)[number], display: string, target: CortecsConfig): void {
	switch (key) {
		case "currency": {
			const value = display.trim();
			if (value && value !== UNSET_VALUE) target.currency = value;
			else delete target.currency;
			return;
		}
		case "routing_fee_percent":
		case "vat_percent": {
			const value = display.trim();
			if (!value || value === UNSET_VALUE) delete target[key];
			// Invalid input becomes NaN so writeConfig's validation reports it instead of dropping it.
			else target[key] = Number(value);
			return;
		}
		case "eu_native":
		case "allow_zero_data_retention": {
			if (display === "on") target[key] = true;
			else if (display === "off") target[key] = false;
			else delete target[key];
			return;
		}
		case "allowed_providers":
		case "quantizations": {
			const items = display
				.split(",")
				.map((item) => item.trim())
				.filter((item) => item.length > 0 && item !== UNSET_VALUE);
			if (items.length > 0) target[key] = items;
			else delete target[key];
			return;
		}
	}
}

/** Rebuild the config object from the panel's current display values, keyed by JSON key. */
function configFromDisplay(display: Record<string, string>): CortecsConfig {
	const values: CortecsConfig = {};
	for (const key of CONFIG_KEYS) applyDisplayValue(key, display[key] ?? UNSET_VALUE, values);
	return values;
}

/**
 * Persist a validated config. The object is re-validated before writing so the panel can
 * never produce a file the extension itself would reject.
 */
function writeConfig(values: CortecsConfig, path: string): string | undefined {
	const { errors } = parseConfig(values);
	if (errors.length > 0) return errors.join("; ");
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(values, null, 2)}\n`, "utf8");
	} catch (error) {
		return `cannot write ${path}: ${errorText(error)}`;
	}
	return undefined;
}

/**
 * A single-line text submenu for a config key, seeded with its current display value.
 * Enter submits the new value; escape cancels without changing it.
 */
function textSubmenu(field: string, initial: string, done: (value: string | undefined) => void): Component {
	const input = new Input({ prompt: `${field}: ` });
	input.setValue(initial);
	input.onSubmit = (value) => done(value);
	input.onEscape = () => done(undefined);
	return {
		// Named methods, not arrows: V8 coverage reports function names, and two anonymous
		// `render`/`handleInput`/`invalidate` functions in one file make `lcov --add-tracefile`
		// reject the report as inconsistent when CI merges the per-version coverage.
		render: function submenuRender(width: number) {
			return input.render(width);
		},
		handleInput: function submenuHandleInput(data: string) {
			input.handleInput(data);
		},
		invalidate: function submenuInvalidate() {
			input.invalidate();
		},
	};
}

/** Panel rows: one per config key, labelled with its human name and showing the JSON key as a hint. */
function configItems(config: CortecsConfig, onSubmenuChange: (open: boolean) => void): SettingItem[] {
	return CONFIG_KEYS.map((key) => {
		const display = displayValue(key, config);
		const meta = CONFIG_LABELS[key];
		const item: SettingItem = {
			id: key,
			label: meta.label,
			currentValue: display.value,
			description: `${key} \u2014 ${meta.hint}`,
		};
		if (display.kind === "boolean") {
			// Booleans cycle on Enter/Space; the values are display words, mapped back on save.
			item.values = [...BOOLEAN_VALUES];
		} else {
			// Text and list keys edit in a single-line input submenu. The open/close pair is
			// reported so the caller can tell typing apart from the save key.
			item.submenu = (currentValue, done) => {
				onSubmenuChange(true);
				return textSubmenu(meta.label, currentValue, (value) => {
					onSubmenuChange(false);
					done(value);
				});
			};
		}
		return item;
	});
}

/**
 * `/cortecs config`: an interactive panel over the same keys config.json holds. It edits the
 * user config by default and can switch to the project config; saving writes the selected
 * file, then refreshes so the listing and the routing filters change together (they must
 * never disagree).
 */
async function openConfigView(ctx: ExtensionCommandContext): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(
			`/cortecs config needs TUI mode. Edit ${userConfigPath()} (user) or ${projectConfigPath()} (project), then run /cortecs refresh.`,
			"warning",
		);
		return;
	}

	// A refresh failure keeps the panel open so the error is seen where it happened and the
	// user can adjust and retry, rather than discovering it after the panel closed.
	let lastError: string | undefined;
	let scope: ConfigScope = "user";
	for (;;) {
		// A broken winning config still fails closed before the panel opens, as it did before.
		const loaded = readConfig();
		if (loaded.error) {
			ctx.ui.notify(`${PROVIDER_NAME} config: ${loaded.error}`, "error");
			return;
		}
		const target = readConfigFile(configPathForScope(scope));
		if (target.error) {
			ctx.ui.notify(`${PROVIDER_NAME} config: ${target.error}`, "error");
			return;
		}

		const result = await ctx.ui.custom<{ saved: boolean } | undefined>((tui, theme, _kb, done) => {
			// Local edit state: nothing touches disk until the user saves. `baseline` is the
			// saved file's display values, so a differing `display` entry marks a dirty row.
			const display: Record<string, string> = {};
			const baseline: Record<string, string> = {};
			for (const key of CONFIG_KEYS) {
				const value = displayValue(key, target.values).value;
				display[key] = value;
				baseline[key] = value;
			}
			let currentScope = scope;

			const scopeLine = (value: ConfigScope): string =>
				theme.fg("dim", `  Editing ${value} config: ${configPathForScope(value)}`);

			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
			const titleText = new Text(theme.fg("accent", theme.bold(`${PROVIDER_NAME} config`)));
			container.addChild(titleText);
			const targetText = new Text(scopeLine(currentScope));
			container.addChild(targetText);
			if (lastError) container.addChild(new Text(theme.fg("error", lastError)));

			// SettingsList keeps its submenu component private, so track whether one is open from
			// the callbacks this code controls: the `submenu` factory opens it and `done` closes it.
			// While open, `s` and `g` are ordinary text input rather than panel keys.
			let submenuOpen = false;

			const items = configItems(target.values, (open) => {
				submenuOpen = open;
			});
			const baseLabels = new Map(items.map((item) => [item.id, item.label]));
			const refreshDirtyMarkers = (): void => {
				let dirty = false;
				for (const item of items) {
					const changed = display[item.id] !== baseline[item.id];
					if (changed) dirty = true;
					item.label = `${baseLabels.get(item.id) ?? item.label}${changed ? " *" : ""}`;
				}
				titleText.setText(theme.fg("accent", theme.bold(`${PROVIDER_NAME} config${dirty ? " *" : ""}`)));
			};

			const settingsList = new SettingsList(
				items,
				Math.min(CONFIG_KEYS.length + 2, 15),
				getSettingsListTheme(),
				(id, newValue) => {
					display[id] = newValue;
					refreshDirtyMarkers();
				},
				() => {
					// Escape cancels: discard the edits, write nothing.
					done(undefined);
				},
			);

			// SettingsList renders its own hint line; append the panel keys to that same line so
			// the panel reads as one footer rather than two stacked hints. While a submenu is
			// open it renders no hint line, so leave its input untouched.
			container.addChild({
				capturesViewportInput: settingsList.capturesViewportInput,
				render: function panelListRender(width: number) {
					const lines = [...settingsList.render(width)];
					if (submenuOpen || lines.length === 0) return lines;
					const lastIndex = lines.length - 1;
					const extra = theme.fg("dim", " · s to save · g switch scope");
					lines[lastIndex] = truncateToWidth(`${lines[lastIndex] ?? ""}${extra}`, width);
					return lines;
				},
				invalidate: function panelListInvalidate() {
					settingsList.invalidate();
				},
			});
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			return {
				capturesViewportInput: settingsList.capturesViewportInput,
				render: function panelRender(width: number) {
					return container.render(width);
				},
				invalidate: function panelInvalidate() {
					container.invalidate();
				},
				handleInput: function panelHandleInput(data: string) {
					if ((data === "s" || data === "S") && !submenuOpen) {
						const error = writeConfig(configFromDisplay(display), configPathForScope(currentScope));
						if (error) {
							ctx.ui.notify(`${PROVIDER_NAME} config: ${error}`, "error");
							return;
						}
						done({ saved: true });
						return;
					}
					if ((data === "g" || data === "G") && !submenuOpen) {
						const nextScope: ConfigScope = currentScope === "user" ? "project" : "user";
						const next = readConfigFile(configPathForScope(nextScope));
						if (next.error) {
							ctx.ui.notify(`${PROVIDER_NAME} config: ${next.error}`, "error");
							return;
						}
						currentScope = nextScope;
						scope = nextScope;
						for (const key of CONFIG_KEYS) {
							const value = displayValue(key, next.values).value;
							display[key] = value;
							baseline[key] = value;
							settingsList.updateValue(key, value);
						}
						refreshDirtyMarkers();
						targetText.setText(scopeLine(currentScope));
						tui.requestRender();
						return;
					}
					settingsList.handleInput(data);
					tui.requestRender();
				},
			};
		});

		if (!result?.saved) return;

		const refresh = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: true, force: true });
		const failure = refresh.errors.get(PROVIDER_ID);
		if (!failure) {
			ctx.ui.notify(`${PROVIDER_NAME} config saved and catalog refreshed: ${catalog.length} models.`, "info");
			return;
		}
		// The file is valid and written; keep the panel open with the error shown and let the
		// user retry the save or cancel. The catalog keeps its previous contents meanwhile.
		lastError = `${PROVIDER_NAME} config saved, but refresh failed: ${failure.message}`;
		ctx.ui.notify(lastError, "error");
	}
}

// =============================================================================
// Extension entry point
// =============================================================================

const COMMAND_ARGUMENTS = ["balance", "config", "models", "refresh"] as const;

type CommandArgument = (typeof COMMAND_ARGUMENTS)[number];

const COMMAND_ARGUMENT_DESCRIPTIONS: Record<CommandArgument, string> = {
	balance: "Show the current project balance (needs a management API key)",
	config: "Edit extension settings in an interactive panel",
	models: "List model display names and ids",
	refresh: "Reload config.json and refetch the catalog",
};

export default function cortecsExtension(pi: ExtensionAPI) {
	// Read filters now: print mode restores the catalog without a network refresh, and
	// chat requests must carry the same filters as the catalog that was listed.
	applyConfig();

	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl: BASE_URL,
		api: API,
		apiKey: `$${API_KEY_ENV}`,
		// Discovered by refreshModels; empty until the first successful refresh.
		models: [],
		refreshModels,
		streamSimple,
	});

	pi.registerCommand("cortecs", {
		description: `Show ${PROVIDER_NAME} catalog status, check the balance (/cortecs balance), list models (/cortecs models), or refresh it (/cortecs refresh)`,
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			// The command takes at most one argument; don't offer more after it.
			const trimmed = prefix.trimStart();
			if (/\s/.test(trimmed)) return null;
			const items = COMMAND_ARGUMENTS.filter((value) => value.startsWith(trimmed)).map((value) => ({
				value,
				label: value,
				description: COMMAND_ARGUMENT_DESCRIPTIONS[value],
			}));
			return items.length > 0 ? items : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const mode = args.trim();

			if (mode === "balance") {
				await showBalance(ctx);
				return;
			}

			if (mode === "refresh") {
				const result = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: true, force: true });
				const failure = result.errors.get(PROVIDER_ID);
				if (failure) {
					ctx.ui.notify(`${PROVIDER_NAME} refresh failed: ${failure.message}`, "error");
					return;
				}
				ctx.ui.notify(`${PROVIDER_NAME} catalog refreshed: ${catalog.length} models.`, "info");
				return;
			}

			if (mode === "config") {
				await openConfigView(ctx);
				return;
			}

			if (mode === "models") {
				ctx.ui.notify(describeModels(), "info");
				return;
			}

			if (mode) {
				ctx.ui.notify(
					`Unknown argument "${mode}". Use /cortecs, /cortecs balance, /cortecs config, /cortecs models or /cortecs refresh.`,
					"warning",
				);
				return;
			}

			ctx.ui.notify(
				describeStatus(ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID)),
				lastError ? "warning" : "info",
			);
		},
	});
}
