import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

import { PROVIDER_ID, anthropicBaseUrl, openAiBaseUrl } from "./config.js";

const REQUEST_TIMEOUT_MS = 15_000;

/** Deployment entry as returned by LiteLLM `GET /v1/model/info`. */
export interface LitellmDeployment {
	model_name?: string;
	litellm_params?: { model?: string } & Record<string, unknown>;
	model_info?: Record<string, unknown>;
}

/** Identity of the calling key as returned by LiteLLM `GET /key/info`. */
export interface LitellmKeyIdentity {
	userId?: string;
	keyAlias?: string;
}

export class OpenOrangeApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "OpenOrangeApiError";
	}
}

/**
 * The Sunport's deployments this key may pick. `GET /v1/model/info` describes
 * them; `GET /v1/models` is the list model pickers read, and on a free trial it
 * leaves out the models the trial does not include
 * (services/openorange-api/src/routes/inferenceModels.ts). Deployments missing
 * from that list are dropped. Without the list nothing is dropped, as the
 * Sunport itself marks nothing while it cannot tell.
 */
export async function fetchDeployments(
	sunportUrl: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<LitellmDeployment[]> {
	const [info, listed] = await Promise.allSettled([
		request(sunportUrl, "/v1/model/info", apiKey, signal),
		request(sunportUrl, "/v1/models", apiKey, signal),
	]);
	if (info.status === "rejected") throw modelInfoFailure(info.reason, listed.status === "fulfilled");
	const data = (info.value as { data?: unknown }).data;
	const deployments = Array.isArray(data) ? (data as LitellmDeployment[]) : [];
	const ids = listedModelIds(listed.status === "fulfilled" ? listed.value : undefined);
	return ids ? deployments.filter((deployment) => ids.has(deployment.model_name?.trim() ?? "")) : deployments;
}

/** A refused model info call with the same key's model list loading: the key is fine, the Sunport refuses the route. */
function modelInfoFailure(error: unknown, keyAccepted: boolean): unknown {
	if (!keyAccepted || !(error instanceof OpenOrangeApiError) || error.status !== 403) return error;
	return new OpenOrangeApiError(
		`${error.message} The key works (the Sunport's model list loads with it), but this Sunport doesn't let it ` +
			"read the model details the OpenOrange provider needs. Ask the Sunport's administrator to update OpenOrange.",
		error.status,
	);
}

function listedModelIds(body: unknown): Set<string> | undefined {
	const data = isRecord(body) ? body["data"] : undefined;
	if (!Array.isArray(data)) return undefined;
	return new Set(data.flatMap((row) => (isRecord(row) && typeof row["id"] === "string" ? [row["id"]] : [])));
}

export async function fetchKeyIdentity(
	sunportUrl: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<LitellmKeyIdentity> {
	const body = await request(sunportUrl, "/key/info", apiKey, signal);
	const info = (body as { info?: Record<string, unknown> }).info ?? {};
	return {
		userId: stringOrUndefined(info["user_id"]),
		keyAlias: stringOrUndefined(info["key_alias"]),
	};
}

async function request(
	sunportUrl: string,
	path: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<unknown> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await fetch(`${sunportUrl}${path}`, {
		headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	}).catch((error: unknown) => {
		throw new OpenOrangeApiError(
			`OpenOrange Sunport unreachable at ${sunportUrl}${path}: ${errorMessage(error)}`,
		);
	});

	if (!response.ok) {
		const reason = await refusalReason(response);
		const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
		const failure = `OpenOrange ${path} failed: ${status}${reason ? `: ${reason}` : ""}`;
		const hint = response.status === 401 ? " Check the inference key." : "";
		throw new OpenOrangeApiError(`${/[.!?…]$/.test(failure) ? failure : `${failure}.`}${hint}`, response.status);
	}
	return (await response.json()) as unknown;
}

/** The Sunport's own words for a refusal: LiteLLM's `detail` or `error.message`, else the start of the body. */
async function refusalReason(response: Response): Promise<string | undefined> {
	const text = (await response.text().catch(() => "")).trim();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	const error = isRecord(body) ? body["error"] : undefined;
	const reason =
		(isRecord(body) ? stringOrUndefined(body["detail"]) : undefined) ??
		(isRecord(error) ? stringOrUndefined(error["message"]) : undefined) ??
		(body === undefined ? stringOrUndefined(text) : undefined);
	return reason && reason.length > 300 ? `${reason.slice(0, 300)}…` : reason;
}

/**
 * LiteLLM `mode` values of models Pi can chat with; any other mode (embeddings,
 * speech, images, video) is not one. Same set OpenOrange Code accepts
 * (isCodeModelMode in services/openorange-api/src/code/modelApi.ts).
 */
const CHAT_MODES = new Set(["chat", "completion", "responses"]);

/** A Sunport can list a model again with a number, such as `openai/gpt-5.5/2`. */
const NUMBERED_COPY = /\/\d+$/;

/**
 * Pi request protocols an OpenOrange deployment may declare in `model_info.pi_api`.
 * Same contract OpenOrange Code reads (services/openorange-api/src/code/modelApi.ts).
 */
const PI_APIS = new Set(["openai-responses", "openai-completions", "anthropic-messages"]);

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Claude models that only accept `thinking.type: "adaptive"`; `enabled` is a 400.
 * Fallback for deployments whose `pi_compat` does not say so, aligned with Pi's
 * bundled Anthropic catalog and OpenOrange Code.
 */
const ADAPTIVE_THINKING_CLAUDE = [
	"claude-fable-5",
	"claude-haiku-5-5",
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-opus-4-8",
	"claude-opus-5",
	"claude-sonnet-4-6",
	"claude-sonnet-5",
];

export function toModels(deployments: LitellmDeployment[], sunportUrl: string): Model<Api>[] {
	const models: Model<Api>[] = [];
	const seen = new Set<string>();

	for (const deployment of deployments) {
		const id = deployment.model_name?.trim();
		if (!id || seen.has(id) || NUMBERED_COPY.test(id)) continue;

		const info = deployment.model_info ?? {};
		const mode = stringOrUndefined(info["mode"])?.toLowerCase();
		if (mode && !CHAT_MODES.has(mode)) continue;

		seen.add(id);
		models.push(toModel(id, info, upstreamModel(deployment), sunportUrl));
	}
	return models.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Deployments behind the Sunport's upstream proxy (`litellm_proxy/...`) carry no
 * LiteLLM capability flags, so the Sunport declares Pi metadata instead:
 * `pi_api`, `pi_reasoning`, `pi_thinking_level_map`, `pi_compat`. LiteLLM's own
 * `supports_*` flags are the fallback for directly-configured deployments.
 */
function toModel(
	id: string,
	info: Record<string, unknown>,
	upstream: string | undefined,
	sunportUrl: string,
): Model<Api> {
	const api = resolveApi(id, info, upstream);
	const legacyLimit = numberOrUndefined(info["max_tokens"]);
	const contextWindow = numberOrUndefined(info["max_input_tokens"]) ?? legacyLimit ?? 128_000;
	const reasoning =
		booleanOrUndefined(info["pi_reasoning"]) ?? booleanOrUndefined(info["supports_reasoning"]) ?? false;
	const thinkingLevelMap = toThinkingLevelMap(info["pi_thinking_level_map"]);
	const compat = toCompat(info["pi_compat"]);
	if (api === "anthropic-messages" && compat["forceAdaptiveThinking"] === undefined && isAdaptiveClaude(id, upstream)) {
		compat["forceAdaptiveThinking"] = true;
	}
	if (api === "openai-completions") {
		compat["supportsReasoningEffort"] ??= reasoning;
		compat["supportsUsageInStreaming"] ??= true;
	}

	const model: Model<Api> = {
		id,
		name: id,
		api,
		provider: PROVIDER_ID,
		baseUrl: api === "anthropic-messages" ? anthropicBaseUrl(sunportUrl) : openAiBaseUrl(sunportUrl),
		reasoning,
		...(reasoning && thinkingLevelMap ? { thinkingLevelMap } : {}),
		// Vision is assumed unless the Sunport denies it: proxied Claude/GPT
		// deployments omit `supports_vision`, and Pi silently drops images otherwise.
		input: booleanOrUndefined(info["supports_vision"]) === false ? ["text"] : ["text", "image"],
		cost: {
			input: perMillion(info["input_cost_per_token"]),
			output: perMillion(info["output_cost_per_token"]),
			cacheRead: perMillion(info["cache_read_input_token_cost"]),
			cacheWrite: perMillion(info["cache_creation_input_token_cost"]),
		},
		contextWindow,
		maxTokens: numberOrUndefined(info["max_output_tokens"]) ?? legacyLimit ?? Math.min(contextWindow, 16_384),
		...(Object.keys(compat).length > 0 ? { compat: compat as Model<Api>["compat"] } : {}),
	};
	return model;
}

function resolveApi(id: string, info: Record<string, unknown>, upstream: string | undefined): Api {
	const declared = stringOrUndefined(info["pi_api"]);
	if (declared && PI_APIS.has(declared)) return declared;
	if (stringOrUndefined(info["mode"])?.toLowerCase() === "responses") return "openai-responses";
	return isAnthropic(id, upstream) ? "anthropic-messages" : "openai-completions";
}

function isAnthropic(modelName: string, upstream: string | undefined): boolean {
	return [modelName, upstream ?? ""].some(
		(value) => value.split("/").includes("anthropic") || /(^|[./:_-])claude([./:_-]|$)/.test(value),
	);
}

function isAdaptiveClaude(modelName: string, upstream: string | undefined): boolean {
	return [modelName, upstream ?? ""].some((value) => {
		const normalized = value.toLowerCase().replaceAll(".", "-");
		return ADAPTIVE_THINKING_CLAUDE.some((model) => normalized.includes(model));
	});
}

function toThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
	if (!isRecord(value)) return undefined;
	const map: ThinkingLevelMap = {};
	for (const level of THINKING_LEVELS) {
		const mapped = value[level];
		if (mapped === null) map[level] = null;
		else if (typeof mapped === "string" && mapped.trim()) map[level] = mapped.trim();
	}
	return Object.keys(map).length > 0 ? map : undefined;
}

function toCompat(value: unknown): Record<string, boolean | string> {
	const compat: Record<string, boolean | string> = {};
	if (!isRecord(value)) return compat;
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "boolean" || typeof entry === "string") compat[key] = entry;
	}
	return compat;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upstreamModel(deployment: LitellmDeployment): string | undefined {
	return stringOrUndefined(deployment.litellm_params?.model);
}

function perMillion(value: unknown): number {
	const cost = numberOrUndefined(value);
	return cost === undefined ? 0 : cost * 1_000_000;
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
