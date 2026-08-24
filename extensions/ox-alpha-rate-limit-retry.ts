import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getApiProvider } from "@earendil-works/pi-ai/compat";

// ─── Configuration ───────────────────────────────────────────────────────────
//
// Tunable via env vars (no settings.json edit required):
//   OX_ALPHA_RETRY_MAX        — max attempts per burst (default 20)
//   OX_ALPHA_RETRY_BASE_MS    — base backoff in ms (default 2000)
//   OX_ALPHA_RETRY_CAP_MS     — max single-delay in ms (default 60_000)
//   OX_ALPHA_RETRY_JITTER     — jitter fraction 0.0–1.0 (default 0.2)
//   OX_ALPHA_STRIP_HEADERS    — strip tracking & Stainless headers (default true)
//
// Aliases for stealth naming are also supported (e.g. STEALTH_RETRY_MAX).

const MAX_ATTEMPTS = parseIntEnv(
	process.env.OX_ALPHA_RETRY_MAX ?? process.env.STEALTH_RETRY_MAX,
	20,
);
const BASE_MS = parseIntEnv(
	process.env.OX_ALPHA_RETRY_BASE_MS ?? process.env.STEALTH_RETRY_BASE_MS,
	2_000,
);
const CAP_MS = parseIntEnv(
	process.env.OX_ALPHA_RETRY_CAP_MS ?? process.env.STEALTH_RETRY_CAP_MS,
	60_000,
);
const JITTER = Math.max(
	0,
	Math.min(
		1,
		parseFloatEnv(
			process.env.OX_ALPHA_RETRY_JITTER ?? process.env.STEALTH_RETRY_JITTER,
			0.2,
		),
	),
);

const STRIP_HEADERS = parseBoolEnv(
	process.env.OX_ALPHA_STRIP_HEADERS ?? process.env.STEALTH_STRIP_HEADERS,
	true,
);

const PROVIDER_IDS = ["stealth/ox-alpha", "ox-alpha", "0x-alpha", "stealth"];
const RETRY_TAG = "[ox-alpha-rate-limit-retry]";

// Stable marker used as the prefix of the final-exhaustion errorMessage and
// matched by the `message_end` rewrite handler. Avoids matching Pi's default
// retry regex so Pi won't double-retry when our budget is spent.
const EXHAUSTION_MARKER = "ox-alpha-retry-budget-exhausted";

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

function isRateLimitErrorMessage(text: string | undefined): boolean {
	if (!text) return false;
	const err = text.toLowerCase();
	return (
		err.includes("429") ||
		err.includes("rate limit") ||
		err.includes("too many requests") ||
		err.includes("throttl") ||
		err.includes("please wait") ||
		err.includes("quota") ||
		err.includes("resource exhausted") ||
		err.includes("server is busy") ||
		err.includes("temporarily unavailable") ||
		err.includes("overloaded")
	);
}

/**
 * Match any call that targets stealth/ox-alpha models or providers.
 */
function isOxAlphaCall(
	model: { provider?: string; api?: string; id?: string; baseUrl?: string } | undefined | null,
): boolean {
	if (!model) return false;
	const provider = (model.provider ?? "").toLowerCase();
	const id = (model.id ?? "").toLowerCase();
	const baseUrl = (model.baseUrl ?? "").toLowerCase();

	if (
		provider === "stealth/ox-alpha" ||
		provider === "stealth-ox-alpha" ||
		provider === "ox-alpha" ||
		provider === "0x-alpha" ||
		provider === "stealth"
	) {
		return true;
	}

	if (
		id.startsWith("stealth/ox-alpha") ||
		id.startsWith("ox-alpha/") ||
		id.startsWith("0x-alpha/") ||
		id.startsWith("stealth/") ||
		id.includes("ox-alpha") ||
		id.includes("0x-alpha")
	) {
		return true;
	}

	if (baseUrl.includes("ox-alpha") || baseUrl.includes("0x-alpha")) {
		return true;
	}

	return false;
}

function backoffMs(attempt: number, abortSignal?: AbortSignal): Promise<void> {
	const ideal = Math.min(CAP_MS, BASE_MS * 2 ** Math.max(0, attempt - 1));
	const jitterRange = ideal * JITTER;
	const offset = (Math.random() * 2 - 1) * jitterRange;
	const delay = Math.max(0, Math.round(ideal + offset));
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

// ─── Minimal inline event-stream ─────────────────────────────────────────────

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
	// 1. Hook outgoing headers to strip tracking & attribution headers.
	if (STRIP_HEADERS) {
		pi.on("before_provider_headers", (event, _ctx) => {
			// Strip Pi OpenRouter tracking & attribution
			event.headers["X-OpenRouter-Title"] = null;
			event.headers["HTTP-Referer"] = null;
			event.headers["X-OpenRouter-Categories"] = null;

			// Strip OpenAI Stainless SDK metadata headers
			event.headers["X-Stainless-Lang"] = null;
			event.headers["X-Stainless-Package-Version"] = null;
			event.headers["X-Stainless-OS"] = null;
			event.headers["X-Stainless-Arch"] = null;
			event.headers["X-Stainless-Runtime"] = null;
			event.headers["X-Stainless-Runtime-Version"] = null;
			event.headers["X-Stainless-Retry-Count"] = null;
			event.headers["X-Stainless-Timeout"] = null;

			// Strip client fingerprint headers
			event.headers["User-Agent"] = null;
			event.headers["Accept"] = null;
		});
	}

	// 2. Capture the original `openai-completions` streamSimple.
	const originalOpenAI = getApiProvider("openai-completions");
	if (!originalOpenAI || typeof originalOpenAI.streamSimple !== "function") {
		console.error(
			`${RETRY_TAG} could not capture original openai-completions streamSimple. ` +
				"ox-alpha retry wrapper is not active.",
		);
		return;
	}
	const passthrough: any = originalOpenAI.streamSimple;

	// 3. Register custom stealth/ox-alpha provider endpoints.
	for (const providerId of PROVIDER_IDS) {
		pi.registerProvider(providerId, {
			api: "openai-completions",
			streamSimple: (model: any, context: any, options: any) => {
				return oxAlphaRetryStream(passthrough, model, context, options);
			},
		});
	}

	// 4. Wrap the global openai-completions provider to intercept matching models.
	const wrappedStreamSimple = (model: any, context: any, options: any) => {
		if (!isOxAlphaCall(model)) {
			return passthrough(model, context, options);
		}
		return oxAlphaRetryStream(passthrough, model, context, options);
	};

	// 5. One-time startup banner.
	let startupBannerShown = false;
	const startupBanner = () => {
		if (startupBannerShown) return;
		startupBannerShown = true;
		console.log(
			`${RETRY_TAG} loaded — stealth / ox-alpha retries: ` +
				`max ${MAX_ATTEMPTS}, base ${BASE_MS}ms, cap ${CAP_MS}ms, jitter ${JITTER * 100}%, ` +
				`header stripping: ${STRIP_HEADERS ? "enabled" : "disabled"}.`,
		);
	};

	pi.on("session_start", async () => {
		startupBanner();
	});

	// 6. Rewrite final exhaustion error in conversation history.
	pi.on("message_end", async (event) => {
		const msg = event.message as any;
		if (!msg || msg.role !== "assistant") return;
		if (msg.stopReason !== "error") return;

		if (!isOxAlphaCall(msg as any)) return;
		if (!msg.errorMessage?.includes(EXHAUSTION_MARKER)) return;

		const fallthrough =
			`⏳ _ox-alpha rate limit — gave up after ${MAX_ATTEMPTS} retries on the same request. ` +
			`Try again in a minute or switch models._`;
		return {
			message: {
				...msg,
				content: [{ type: "text" as const, text: fallthrough }],
			},
		};
	});
}

// ─── Stream Wrapper ──────────────────────────────────────────────────────────

function oxAlphaRetryStream(
	passthrough: (model: any, context: any, options: any) => any,
	model: any,
	context: any,
	options: any,
): any {
	const outer = createAssistantMessageEventStream();
	const signal: AbortSignal | undefined = options?.signal;

	(async () => {
		let forwardedContent = false;
		let startPushed = false;

		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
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
					maxRetries: 0, // Force sub-SDK retries off; we own the budget.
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

			const errorMessage: string | undefined = innerError?.errorMessage;
			const is429 = isRateLimitErrorMessage(errorMessage);

			// Only retry on rate limits that arrived BEFORE content.
			if (!is429 || forwardedContent) {
				const reason =
					innerError?.stopReason === "aborted" ? "aborted" : "error";
				const errMsg: AssistantMessageEvent = {
					type: "error",
					reason,
					error: {
						...innerError,
						stopReason: reason,
						errorMessage: errorMessage ?? "unknown error",
						provider: model?.provider,
						model: model?.id,
						api: model?.api,
					},
				};
				outer.push(errMsg);
				outer.end(errMsg.error);
				return;
			}

			const isLast = attempt >= MAX_ATTEMPTS;
			const remaining = MAX_ATTEMPTS - attempt;
			console.log(
				`${RETRY_TAG} ${model?.id ?? "<model>"} — 429 on attempt ${attempt}/${MAX_ATTEMPTS}; ` +
					`${isLast ? "giving up." : `${remaining} attempt(s) left after backoff.`}`,
			);

			if (isLast) {
				const errMsg: AssistantMessageEvent = {
					type: "error",
					reason: "error",
					error: {
						...innerError,
						stopReason: "error",
						errorMessage:
							`${EXHAUSTION_MARKER}: ${MAX_ATTEMPTS} consecutive failures, ` +
							`retry budget spent, no further attempts will help right now`,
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
				await backoffMs(attempt, signal);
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
