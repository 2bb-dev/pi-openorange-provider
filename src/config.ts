export const PROVIDER_ID = "openorange";
export const PROVIDER_NAME = "OpenOrange";

/** Sunport root, e.g. https://your-sunport.openorange.cloud (LiteLLM is served from the apex host). */
export const BASE_URL_ENV = "OPENORANGE_BASE_URL";
/** Inference key (LiteLLM virtual key) created on the Sunport's API page. */
export const API_KEY_ENV = "OPENORANGE_API_KEY";
/** LiteLLM user the inference key belongs to; sent for spend attribution. */
export const USER_ID_ENV = "OPENORANGE_USER_ID";

/**
 * OpenOrange serves LiteLLM on the apex host and the web console on `web.<host>`
 * (deploy/nginx/templates/llm.conf.template). Only public HTTPS Sunports are
 * accepted: an inference key is a bearer secret and loopback/plain-HTTP targets
 * are not OpenOrange Sunports.
 */
export function normalizeBaseUrl(input: string): string {
	const raw = input.trim();
	if (!raw) throw new Error("OpenOrange Sunport address is required");

	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
	let url: URL;
	try {
		url = new URL(withScheme);
	} catch {
		throw new Error(`Invalid OpenOrange Sunport address: ${raw}`);
	}

	if (url.protocol !== "https:") {
		throw new Error(`OpenOrange Sunport address must use https, got: ${url.protocol}//`);
	}
	if (isLoopbackHost(url.hostname)) {
		throw new Error(`OpenOrange Sunport address must be a remote host, got: ${url.hostname}`);
	}

	// Accept pasted endpoints such as https://host/v1 or https://host/v1/ and keep the Sunport root.
	const path = url.pathname.replace(/\/+$/, "");
	if (path && path !== "/v1") {
		throw new Error(`OpenOrange Sunport address must be the Sunport root, got path: ${path}`);
	}
	return `${url.protocol}//${url.host}`;
}

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|]$/g, "");
	return (
		host === "localhost" ||
		host === "::1" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		/^127\./.test(host)
	);
}

/** OpenAI-compatible surface: POST {base}/v1/chat/completions. */
export function openAiBaseUrl(sunportUrl: string): string {
	return `${sunportUrl}/v1`;
}

/** Anthropic surface: the SDK appends /v1/messages to this base. */
export function anthropicBaseUrl(sunportUrl: string): string {
	return sunportUrl;
}
