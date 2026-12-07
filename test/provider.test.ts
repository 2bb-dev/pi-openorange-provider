import {
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type ApiKeyCredential,
	type AuthContext,
	type AuthPrompt,
	type ModelsStoreEntry,
	type ProviderAuthInteraction,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOpenOrangeProvider } from "../src/provider.js";

const SUNPORT = "https://acme.openorange.ai";

const MODEL_INFO = {
	data: [
		{
			model_name: "anthropic/claude-sonnet-5",
			model_info: { mode: "chat", max_input_tokens: 200_000, max_output_tokens: 64_000 },
		},
		{ model_name: "openai/gpt-5.5", model_info: { mode: "responses" } },
	],
};

function stubSunport(overrides: Record<string, unknown> = {}) {
	const fetchMock = vi.fn(async (url: string | URL) => {
		const path = new URL(String(url)).pathname;
		if (path === "/v1/model/info") return Response.json(overrides["modelInfo"] ?? MODEL_INFO);
		if (path === "/key/info") {
			return Response.json(overrides["keyInfo"] ?? { info: { user_id: "sasha", key_alias: "pi-sasha" } });
		}
		return new Response("not found", { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function interaction(answers: string[]): ProviderAuthInteraction {
	const queue = [...answers];
	return {
		signal: new AbortController().signal,
		prompt: async (_prompt: AuthPrompt) => {
			const next = queue.shift();
			if (next === undefined) throw new Error("unexpected prompt");
			return next;
		},
		notify: () => undefined,
	};
}

function authContext(env: Record<string, string> = {}): AuthContext {
	return {
		env: async (name: string) => env[name],
		fileExists: async () => false,
	};
}

function operationSignal(): AbortSignal {
	return new AbortController().signal;
}

function memoryStore() {
	let value: ModelsStoreEntry | undefined;
	return {
		context(credential: ApiKeyCredential | undefined, allowNetwork: boolean): RefreshModelsContext {
			return {
				credential,
				stored: value,
				publish: async ({ persist, update }) => {
					if (persist === null) value = undefined;
					else if (persist !== undefined) value = persist;
					update?.();
					return true;
				},
				allowNetwork,
				signal: operationSignal(),
			};
		},
		read: () => value,
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env["OPENORANGE_BASE_URL"];
	delete process.env["OPENORANGE_API_KEY"];
});

describe("login", () => {
	it("stores the Sunport, the key, and the key owner", async () => {
		stubSunport();
		const provider = createOpenOrangeProvider();
		const credential = await provider.auth.apiKey?.login?.(
			interaction(["acme.openorange.ai", "sk-test"]),
		);
		expect(credential).toEqual({
			type: "api_key",
			key: "sk-test",
			env: { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_USER_ID: "sasha" },
		});
		expect(provider.getModels().map((model) => model.id)).toEqual([
			"anthropic/claude-sonnet-5",
			"openai/gpt-5.5",
		]);
	});

	it("rejects a localhost Sunport before asking for the key", async () => {
		stubSunport();
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.login?.(interaction(["http://localhost:4000", "sk-test"])),
		).rejects.toThrow(/https/);
	});

	it("fails when the key is rejected by the Sunport", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 401 })));
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-bad"])),
		).rejects.toThrow("OpenOrange /v1/model/info failed: 401: no. Check the inference key.");
	});

	it("lists a key's models from the Sunport's customer model info", async () => {
		// What a Sunport's proxy shows a model key: public names, capabilities and prices, no routes.
		const sol = {
			mode: "responses",
			max_input_tokens: 500_000,
			max_output_tokens: 128_000,
			input_cost_per_token: 0.000002,
			output_cost_per_token: 0.00001,
			cache_read_input_token_cost: 0.0000001,
			cache_creation_input_token_cost: 0.0000025,
			pi_api: "openai-responses",
			pi_reasoning: true,
			pi_thinking_level_map: { off: null, minimal: null, low: "low", high: "high", xhigh: "xhigh" },
		};
		const opus = {
			mode: "chat",
			max_input_tokens: 1_000_000,
			pi_api: "anthropic-messages",
			pi_reasoning: true,
			pi_compat: { forceAdaptiveThinking: true },
		};
		stubSunport({
			modelInfo: {
				data: [
					{ model_name: "openai/gpt-6.2-sol", litellm_params: { model: "openai/gpt-6.2-sol" }, model_info: sol },
					{
						model_name: "anthropic/claude-opus-5-5",
						litellm_params: { model: "anthropic/claude-opus-5-5" },
						model_info: opus,
					},
				],
			},
		});
		const provider = createOpenOrangeProvider();
		await provider.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-test"]));
		const byId = new Map(provider.getModels().map((model) => [model.id, model]));
		expect(byId.get("openai/gpt-6.2-sol")).toMatchObject({
			api: "openai-responses",
			baseUrl: `${SUNPORT}/v1`,
			reasoning: true,
			contextWindow: 500_000,
			maxTokens: 128_000,
			cost: { input: 2, output: 10, cacheRead: expect.closeTo(0.1, 10), cacheWrite: 2.5 },
			thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high", xhigh: "xhigh" },
		});
		expect(byId.get("anthropic/claude-opus-5-5")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: SUNPORT,
			compat: { forceAdaptiveThinking: true },
		});
	});

	it("still logs in when /key/info is unavailable", async () => {
		stubSunport({ keyInfo: undefined });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string | URL) =>
				new URL(String(url)).pathname === "/v1/model/info"
					? Response.json(MODEL_INFO)
					: new Response("forbidden", { status: 403 }),
			),
		);
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-test"])),
		).resolves.toEqual({
			type: "api_key",
			key: "sk-test",
			env: { OPENORANGE_BASE_URL: SUNPORT },
		});
	});

	it("synchronizes Pi model state after login", async () => {
		stubSunport();
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(createOpenOrangeProvider());

		await expect(
			runtime.login("openorange", "api_key", interaction(["acme.openorange.ai", "sk-test"])),
		).resolves.toMatchObject({ type: "api_key", key: "sk-test" });
		expect(runtime.getAvailableSnapshot().filter((model) => model.provider === "openorange")).toHaveLength(
			2,
		);
	});
});

describe("resolve", () => {
	const credential: ApiKeyCredential = {
		type: "api_key",
		key: "sk-test",
		env: { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_USER_ID: "sasha" },
	};

	it("uses the stored credential", async () => {
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.resolve({ ctx: authContext(), credential, signal: operationSignal() }),
		).resolves.toEqual({
			auth: { apiKey: "sk-test" },
			env: { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_USER_ID: "sasha" },
			source: `stored credential (acme.openorange.ai)`,
		});
	});

	it("falls back to environment configuration", async () => {
		const provider = createOpenOrangeProvider();
		const ctx = authContext({
			OPENORANGE_BASE_URL: "acme.openorange.ai",
			OPENORANGE_API_KEY: "sk-env",
		});
		await expect(
			provider.auth.apiKey?.resolve({ ctx, credential: undefined, signal: operationSignal() }),
		).resolves.toEqual({
			auth: { apiKey: "sk-env" },
			env: { OPENORANGE_BASE_URL: SUNPORT },
			source: "OPENORANGE_BASE_URL (acme.openorange.ai)",
		});
	});

	it("is unconfigured without a key", async () => {
		const provider = createOpenOrangeProvider();
		const ctx = authContext({ OPENORANGE_BASE_URL: SUNPORT });
		await expect(
			provider.auth.apiKey?.resolve({ ctx, credential: undefined, signal: operationSignal() }),
		).resolves.toBeUndefined();
	});

	it("is unconfigured when the stored Sunport address is not usable", async () => {
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext(),
				credential: { type: "api_key", key: "sk-test", env: { OPENORANGE_BASE_URL: "localhost" } },
				signal: operationSignal(),
			}),
		).resolves.toBeUndefined();
	});
});

describe("refreshModels", () => {
	const credential: ApiKeyCredential = {
		type: "api_key",
		key: "sk-test",
		env: { OPENORANGE_BASE_URL: SUNPORT },
	};

	it("fetches and persists the Sunport catalog", async () => {
		stubSunport();
		const provider = createOpenOrangeProvider();
		const store = memoryStore();
		await provider.refreshModels?.(store.context(credential, true));
		expect(provider.getModels()).toHaveLength(2);
		expect(store.read()?.models).toHaveLength(2);
	});

	it("serves the cached catalog offline", async () => {
		stubSunport();
		const first = createOpenOrangeProvider();
		await first.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-test"]));

		const offline = createOpenOrangeProvider();
		await offline.refreshModels?.({
			credential,
			stored: { models: first.getModels(), checkedAt: Date.now() },
			publish: async ({ update }) => {
				update?.();
				return true;
			},
			allowNetwork: false,
			signal: operationSignal(),
		});
		expect(offline.getModels()).toHaveLength(2);
	});

	it.each(["https://other.openorange.ai", `${SUNPORT}:8443`, `${SUNPORT}.example`])(
		"drops a catalog cached for another origin (%s)",
		async (cachedSunport) => {
			stubSunport();
			const store = memoryStore();
			const first = createOpenOrangeProvider();
			await first.refreshModels?.(
				store.context(
					{ ...credential, env: { OPENORANGE_BASE_URL: cachedSunport } },
					true,
				),
			);
			expect(first.getModels()).toHaveLength(2);

			const offline = createOpenOrangeProvider();
			await offline.refreshModels?.(store.context(credential, false));
			expect(offline.getModels()).toEqual([]);
		},
	);

	it("does nothing without configuration", async () => {
		const fetchMock = stubSunport();
		const provider = createOpenOrangeProvider();
		await provider.refreshModels?.(memoryStore().context(undefined, true));
		expect(fetchMock).not.toHaveBeenCalled();
		expect(provider.getModels()).toEqual([]);
	});
});
