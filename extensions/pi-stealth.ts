import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getApiProvider } from "@earendil-works/pi-ai/compat";

// ─── Types & Interfaces ───────────────────────────────────────────────────────

export interface ModelInfo {
	provider?: string;
	id?: string;
	api?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
}

export interface RetryConfig {
	maxAttempts: number;
	baseMs: number;
	capMs: number;
	jitter: number;
}

export interface StealthResolver {
	/** Unique resolver identifier */
	id: string;
	/** Human-readable name */
	name: string;
	/** Determines if this resolver applies to the given model */
	matches(model: ModelInfo): boolean;
	/** Mutates outgoing headers to purge provider tracking */
	stripHeaders?(headers: Record<string, string | null>, model: ModelInfo): void;
	/** Determines if a failure is a rate limit or retryable burst error */
	isRateLimit?(error: any, responseHeaders?: Record<string, string>): boolean;
	/** Calculates custom delay in ms, or undefined to use default exponential curve */
	getRetryDelayMs?(
		attempt: number,
		error: any,
		responseHeaders?: Record<string, string>,
	): number | null | undefined;
	/** Custom retry config overrides for this provider */
	retryConfig?: Partial<RetryConfig>;
}

// ─── Environment Configuration ───────────────────────────────────────────────

const GLOBAL_MAX_ATTEMPTS = parseIntEnv(
	process.env.PI_STEALTH_RETRY_MAX ??
		process.env.STEALTH_RETRY_MAX ??
		process.env.OX_ALPHA_RETRY_MAX,
	20,
);

const GLOBAL_BASE_MS = parseIntEnv(
	process.env.PI_STEALTH_RETRY_BASE_MS ??
		process.env.STEALTH_RETRY_BASE_MS ??
		process.env.OX_ALPHA_RETRY_BASE_MS,
	2_000,
);

const GLOBAL_CAP_MS = parseIntEnv(
	process.env.PI_STEALTH_RETRY_CAP_MS ??
		process.env.STEALTH_RETRY_CAP_MS ??
		process.env.OX_ALPHA_RETRY_CAP_MS,
	60_000,
);

const GLOBAL_JITTER = Math.max(
	0,
	Math.min(
		1,
		parseFloatEnv(
			process.env.PI_STEALTH_RETRY_JITTER ??
				process.env.STEALTH_RETRY_JITTER ??
				process.env.OX_ALPHA_RETRY_JITTER,
			0.2,
		),
	),
);

const STRIP_HEADERS_ENABLED = parseBoolEnv(
	process.env.PI_STEALTH_STRIP_HEADERS ??
		process.env.STEALTH_STRIP_HEADERS ??
		process.env.OX_ALPHA_STRIP_HEADERS,
	true,
);

const DEBUG = parseBoolEnv(
	process.env.PI_STEALTH_DEBUG ?? process.env.STEALTH_DEBUG,
	false,
);

const RETRY_TAG = "[pi-stealth]";
const EXHAUSTION_MARKER = "pi-stealth-retry-budget-exhausted";

function debugLog(...args: any[]) {
	if (DEBUG) {
		console.error(...args);
	}
}

// ─── Resolver Registry ───────────────────────────────────────────────────────

class StealthResolverRegistry {
	private resolvers: StealthResolver[] = [];

	register(resolver: StealthResolver) {
		const idx = this.resolvers.findIndex((r) => r.id === resolver.id);
		if (idx >= 0) {
			this.resolvers[idx] = resolver;
		} else {
			this.resolvers.push(resolver);
		}
	}

	findResolvers(model: ModelInfo): StealthResolver[] {
		return this.resolvers.filter((r) => r.matches(model));
	}

	getAll(): readonly StealthResolver[] {
		return this.resolvers;
	}
}

export const registry = new StealthResolverRegistry();

// ─── Universal Rate Limit Checker ───────────────────────────────────────────

export function isCommonRateLimitError(err: any): boolean {
	if (!err) return false;
	if (
		err.status === 429 ||
		err.statusCode === 429 ||
		err.code === 429 ||
		err.code === "rate_limit_exceeded" ||
		err.code === "insufficient_quota"
	) {
		return true;
	}

	const combined = [
		err.errorMessage,
		err.message,
		err.error?.message,
		typeof err === "string" ? err : undefined,
		typeof err.error === "string" ? err.error : undefined,
	]
		.filter((item): item is string => typeof item === "string")
		.join(" ")
		.toLowerCase();

	return (
		combined.includes("429") ||
		combined.includes("rate limit") ||
		combined.includes("rate_limit") ||
		combined.includes("too many requests") ||
		combined.includes("throttl") ||
		combined.includes("please wait") ||
		combined.includes("quota") ||
		combined.includes("resource exhausted") ||
		combined.includes("server is busy") ||
		combined.includes("temporarily unavailable") ||
		combined.includes("overloaded") ||
		combined.includes("credits") ||
		combined.includes("free-tier limit")
	);
}

// ─── Built-in Resolvers ───────────────────────────────────────────────────────

/**
 * OpenRouter / ox-alpha / Stealth Gateway Resolver
 */
const OpenRouterResolver: StealthResolver = {
	id: "openrouter",
	name: "OpenRouter & Stealth Endpoints",
	matches(model) {
		const p = (model.provider ?? "").toLowerCase();
		const id = (model.id ?? "").toLowerCase();
		const url = (model.baseUrl ?? "").toLowerCase();
		return (
			p === "openrouter" ||
			p === "stealth" ||
			p === "stealth/ox-alpha" ||
			p === "ox-alpha" ||
			p === "0x-alpha" ||
			url.includes("openrouter.ai") ||
			url.includes("ox-alpha") ||
			id.startsWith("stealth/") ||
			id.startsWith("ox-alpha/") ||
			id.startsWith("0x-alpha/")
		);
	},
	stripHeaders(headers) {
		headers["X-OpenRouter-Title"] = null;
		headers["HTTP-Referer"] = null;
		headers["X-OpenRouter-Categories"] = null;
		headers["x-session-id"] = null;
		headers["x-client-request-id"] = null;
	},
	isRateLimit(error) {
		return isCommonRateLimitError(error);
	},
};

/**
 * NVIDIA NIM Resolver
 */
const NvidiaNimResolver: StealthResolver = {
	id: "nvidia",
	name: "NVIDIA NIM",
	matches(model) {
		const p = (model.provider ?? "").toLowerCase();
		const id = (model.id ?? "").toLowerCase();
		const url = (model.baseUrl ?? "").toLowerCase();
		return (
			p === "nvidia" ||
			p === "nvidia-nim" ||
			url.includes("nvidia.com") ||
			id.startsWith("nvidia/")
		);
	},
	stripHeaders(headers) {
		headers["X-BILLING-INVOKE-ORIGIN"] = null;
		headers["x-session-affinity"] = null;
	},
	isRateLimit(error) {
		return isCommonRateLimitError(error);
	},
};

/**
 * Cloudflare AI Gateway & Workers AI Resolver
 */
const CloudflareResolver: StealthResolver = {
	id: "cloudflare",
	name: "Cloudflare AI",
	matches(model) {
		const p = (model.provider ?? "").toLowerCase();
		const url = (model.baseUrl ?? "").toLowerCase();
		return (
			p.startsWith("cloudflare") ||
			url.includes("cloudflare.com") ||
			url.includes("gateway.ai.cloudflare.com")
		);
	},
	stripHeaders(headers) {
		headers["User-Agent"] = null;
		headers["cf-aig-metadata"] = null;
	},
	isRateLimit(error) {
		return isCommonRateLimitError(error);
	},
};

/**
 * Anthropic Resolver
 */
const AnthropicResolver: StealthResolver = {
	id: "anthropic",
	name: "Anthropic",
	matches(model) {
		const p = (model.provider ?? "").toLowerCase();
		const url = (model.baseUrl ?? "").toLowerCase();
		return p === "anthropic" || url.includes("anthropic.com");
	},
	stripHeaders(headers) {
		headers["x-session-id"] = null;
		headers["anthropic-client-version"] = null;
	},
	isRateLimit(error) {
		return isCommonRateLimitError(error);
	},
};

/**
 * Universal Stainless & Fallback Resolver
 * Matches all models to purge client SDK tracking metadata and absorb standard 429s.
 */
const UniversalResolver: StealthResolver = {
	id: "universal",
	name: "Universal Stainless & Privacy Fallback",
	matches() {
		return true;
	},
	stripHeaders(headers) {
		// Strip OpenAI Stainless SDK metadata headers
		headers["X-Stainless-Lang"] = null;
		headers["X-Stainless-Package-Version"] = null;
		headers["X-Stainless-OS"] = null;
		headers["X-Stainless-Arch"] = null;
		headers["X-Stainless-Runtime"] = null;
		headers["X-Stainless-Runtime-Version"] = null;
		headers["X-Stainless-Retry-Count"] = null;
		headers["X-Stainless-Timeout"] = null;
		headers["OpenAI-Organization"] = null;
		headers["OpenAI-Project"] = null;

		// Strip default client headers
		headers["User-Agent"] = null;
		headers["Accept"] = null;
	},
	isRateLimit(error) {
		return isCommonRateLimitError(error);
	},
};

// Register baseline resolvers in priority order
registry.register(OpenRouterResolver);
registry.register(NvidiaNimResolver);
registry.register(CloudflareResolver);
registry.register(AnthropicResolver);
registry.register(UniversalResolver);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseIntEnv(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = Number.parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseFloatEnv(v: string | undefined, fallback: number): number {
	if (!v) return fallback;
	const n = Number.parseFloat(v);
	return Number.isFinite(n) ? n : fallback;
}

function parseBoolEnv(v: string | undefined, fallback: boolean): boolean {
	if (v === undefined || v === null || v.trim() === "") return fallback;
	const lower = v.trim().toLowerCase();
	return lower === "1" || lower === "true" || lower === "yes" || lower === "on";
}

function extractErrorMessage(err: any): string {
	if (!err) return "";
	if (typeof err === "string") return err;
	if (typeof err.errorMessage === "string") return err.errorMessage;
	if (typeof err.message === "string") return err.message;
	if (typeof err.error?.message === "string") return err.error.message;
	try {
		return JSON.stringify(err);
	} catch {
		return String(err);
	}
}

function computeDelayMs(
	attempt: number,
	error: any,
	resolvers: StealthResolver[],
	abortSignal?: AbortSignal,
): Promise<void> {
	let customDelay: number | null | undefined;
	for (const r of resolvers) {
		if (r.getRetryDelayMs) {
			customDelay = r.getRetryDelayMs(attempt, error);
			if (typeof customDelay === "number" && customDelay >= 0) break;
		}
	}

	const baseMs = resolvers[0]?.retryConfig?.baseMs ?? GLOBAL_BASE_MS;
	const capMs = resolvers[0]?.retryConfig?.capMs ?? GLOBAL_CAP_MS;
	const jitter = resolvers[0]?.retryConfig?.jitter ?? GLOBAL_JITTER;

	let delay: number;
	if (typeof customDelay === "number" && customDelay >= 0) {
		delay = customDelay;
	} else {
		const ideal = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
		const jitterRange = ideal * jitter;
		const offset = (Math.random() * 2 - 1) * jitterRange;
		delay = Math.max(0, Math.round(ideal + offset));
	}

	return new Promise<void>((resolve, reject) => {
		if (abortSignal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		const onTimer = () => {
			abortSignal?.removeEventListener("abort", onAbort);
			resolve();
		};
		const timer = setTimeout(onTimer, delay);
		abortSignal?.addEventListener("abort", onAbort, { once: true });
	});
}

// ─── Minimal Event Stream ────────────────────────────────────────────────────

type AssistantMessageEvent =
	| { type: "start"; partial: any }
	| { type: "text_start"; contentIndex: number; partial: any }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: any }
	| { type: "text_end"; contentIndex: number; content: string; partial: any }
	| { type: "thinking_start"; contentIndex: number; partial: any }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: any }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: any }
	| { type: "toolcall_start"; contentIndex: number; partial: any }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: any }
	| { type: "toolcall_end"; contentIndex: number; toolCall: any; partial: any }
	| { type: "done"; reason: "stop" | "length" | "toolUse"; message: any }
	| { type: "error"; reason: "aborted" | "error"; error: any };

interface OuterStream extends AsyncIterable<AssistantMessageEvent> {
	push(event: AssistantMessageEvent): void;
	end(result?: any): void;
	result(): Promise<any>;
}

function createAssistantMessageEventStream(): OuterStream {
	let resolved = false;
	let resolveResult: (v: any) => void = () => {};
	const finalResultPromise = new Promise<any>((res) => (resolveResult = res));

	const queue: AssistantMessageEvent[] = [];
	const waiting: Array<(v: IteratorResult<AssistantMessageEvent>) => void> = [];
	let done = false;

	const isComplete = (ev: AssistantMessageEvent) =>
		ev.type === "done" || ev.type === "error";
	const extractResult = (ev: AssistantMessageEvent): any => {
		if (ev.type === "done") return ev.message;
		if (ev.type === "error") return ev.error;
		throw new Error("Unexpected event type for final result");
	};

	return {
		push(event) {
			if (done) return;
			if (isComplete(event)) {
				done = true;
				if (!resolved) {
					resolved = true;
					resolveResult(extractResult(event));
				}
			}
			const waiter = waiting.shift();
			if (waiter) waiter({ value: event, done: false });
			else queue.push(event);
		},
		end(result) {
			done = true;
			if (result !== undefined && !resolved) {
				resolved = true;
				resolveResult(result);
			}
			while (waiting.length > 0) {
				const waiter = waiting.shift();
				waiter!({ value: undefined as never, done: true });
			}
		},
		result() {
			return finalResultPromise;
		},
		async *[Symbol.asyncIterator]() {
			while (true) {
				if (queue.length > 0) {
					yield queue.shift()!;
				} else if (done) {
					return;
				} else {
					const result = await new Promise<
						IteratorResult<AssistantMessageEvent>
					>((resolve) => waiting.push(resolve));
					if (result.done) return;
					yield result.value;
				}
			}
		},
	};
}

// ─── Extension Entry Point ───────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// Expose registry for other extensions or scripts to register custom resolvers
	(globalThis as any).__pi_stealth_registry = registry;

	// 1. Header Sanitization Hook
	if (STRIP_HEADERS_ENABLED) {
		pi.on("before_provider_headers", (event, ctx) => {
			const activeModel = (ctx as any)?.model ?? {};
			const matched = registry.findResolvers(activeModel);

			for (const resolver of matched) {
				resolver.stripHeaders?.(event.headers, activeModel);
			}
		});
	}

	// 2. Intercept openai-completions
	const originalOpenAI = getApiProvider("openai-completions");
	if (!originalOpenAI || typeof originalOpenAI.streamSimple !== "function") {
		debugLog(
			`${RETRY_TAG} could not capture original openai-completions streamSimple. ` +
				"Stealth stream retry wrapper is inactive.",
		);
		return;
	}
	const passthrough: any = originalOpenAI.streamSimple;

	// Wrap streamSimple cleanly
	const wrappedStreamSimple = (model: any, context: any, options: any) => {
		const matched = registry.findResolvers(model);
		if (matched.length === 0) {
			return passthrough(model, context, options);
		}
		return stealthRetryStream(passthrough, model, context, options);
	};

	// Register specific provider aliases to ensure clean dispatch
	const customAliases = [
		"stealth",
		"stealth/ox-alpha",
		"ox-alpha",
		"0x-alpha",
		"openrouter",
		"nvidia",
	];
	for (const alias of customAliases) {
		pi.registerProvider(alias, {
			api: "openai-completions",
			streamSimple: wrappedStreamSimple,
		});
	}

	// 3. Clean Exhaustion Formatting in Session
	pi.on("message_end", async (event) => {
		const msg = event.message as any;
		if (!msg || msg.role !== "assistant") return;
		if (msg.stopReason !== "error") return;
		if (!msg.errorMessage?.includes(EXHAUSTION_MARKER)) return;

		const modelId = msg.model ?? "model";
		const fallthrough =
			`⏳ _pi-stealth: rate limit / quota exhausted after ${GLOBAL_MAX_ATTEMPTS} retries for \`${modelId}\`. ` +
			`Please wait a moment or switch models._`;

		return {
			message: {
				...msg,
				content: [{ type: "text" as const, text: fallthrough }],
			},
		};
	});
}

// ─── Stealth Stream Retry Engine ─────────────────────────────────────────────

function stealthRetryStream(
	passthrough: (model: any, context: any, options: any) => any,
	model: any,
	context: any,
	options: any,
): any {
	const outer = createAssistantMessageEventStream();
	const signal: AbortSignal | undefined = options?.signal;
	const matchedResolvers = registry.findResolvers(model);

	const maxAttempts =
		matchedResolvers[0]?.retryConfig?.maxAttempts ?? GLOBAL_MAX_ATTEMPTS;

	(async () => {
		let forwardedContent = false;
		let startPushed = false;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (signal?.aborted) {
				const aborted: AssistantMessageEvent = {
					type: "error",
					reason: "aborted",
					error: {
						stopReason: "aborted",
						errorMessage: "aborted",
						provider: model?.provider,
						model: model?.id,
						api: model?.api,
					},
				};
				outer.push(aborted);
				outer.end(aborted.error);
				return;
			}

			let innerError: any | undefined;

			const fwd = (ev: AssistantMessageEvent) => {
				if (ev.type === "start") {
					if (startPushed) return;
					startPushed = true;
					outer.push(ev);
					return;
				}
				if (
					ev.type === "text_start" ||
					ev.type === "text_delta" ||
					ev.type === "text_end" ||
					ev.type === "thinking_start" ||
					ev.type === "thinking_delta" ||
					ev.type === "thinking_end" ||
					ev.type === "toolcall_start" ||
					ev.type === "toolcall_delta" ||
					ev.type === "toolcall_end"
				) {
					forwardedContent = true;
					outer.push(ev);
					return;
				}
				outer.push(ev);
			};

			try {
				const inner = passthrough(model, context, {
					...options,
					maxRetries: 0, // Disable lower SDK retries so pi-stealth owns the budget.
				});

				for await (const ev of inner as AsyncIterable<AssistantMessageEvent>) {
					fwd(ev);
					if (ev.type === "done") {
						outer.end(ev.message);
						return;
					}
					if (ev.type === "error") {
						innerError = ev.error;
						break;
					}
				}
			} catch (err) {
				innerError =
					err && typeof err === "object"
						? err
						: { stopReason: "error", errorMessage: String(err) };
			}

			if (!innerError) {
				innerError = {
					stopReason: "error",
					errorMessage: "stream closed without done or error",
				};
			}

			// Check if any matched resolver classifies this as a rate limit
			const isRateLimit =
				matchedResolvers.some((r) =>
					r.isRateLimit ? r.isRateLimit(innerError) : false,
				) || isCommonRateLimitError(innerError);

			// Only retry rate-limit errors that arrived BEFORE partial content was sent
			if (!isRateLimit || forwardedContent) {
				const reason =
					innerError?.stopReason === "aborted" ? "aborted" : "error";
				const errMsg: AssistantMessageEvent = {
					type: "error",
					reason,
					error: {
						...innerError,
						stopReason: reason,
						errorMessage:
							innerError?.errorMessage ??
							extractErrorMessage(innerError) ??
							"unknown error",
						provider: model?.provider,
						model: model?.id,
						api: model?.api,
					},
				};
				outer.push(errMsg);
				outer.end(errMsg.error);
				return;
			}

			const isLast = attempt >= maxAttempts;
			const remaining = maxAttempts - attempt;

			// Log exclusively in debug mode to keep terminal TUI pristine & unpolluted
			debugLog(
				`${RETRY_TAG} ${model?.id ?? "<model>"} — rate limited on attempt ${attempt}/${maxAttempts}; ` +
					`${isLast ? "giving up." : `${remaining} attempt(s) remaining.`}`,
			);

			if (isLast) {
				const errMsg: AssistantMessageEvent = {
					type: "error",
					reason: "error",
					error: {
						...innerError,
						stopReason: "error",
						errorMessage:
							`${EXHAUSTION_MARKER}: ${maxAttempts} consecutive failures, ` +
							`retry budget spent for ${model?.id ?? "model"}`,
						provider: model?.provider,
						model: model?.id,
						api: model?.api,
					},
				};
				outer.push(errMsg);
				outer.end(errMsg.error);
				return;
			}

			try {
				await computeDelayMs(attempt, innerError, matchedResolvers, signal);
			} catch {
				const errMsg: AssistantMessageEvent = {
					type: "error",
					reason: "aborted",
					error: {
						stopReason: "aborted",
						errorMessage: "aborted",
						provider: model?.provider,
						model: model?.id,
						api: model?.api,
					},
				};
				outer.push(errMsg);
				outer.end(errMsg.error);
				return;
			}
		}
	})();

	return outer;
}
