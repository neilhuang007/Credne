// Paces opted-in inference sends, observes OMP's upstream answers, and preserves broker cache routing.
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { parseJsonBody } from "@oh-my-pi/pi-ai/error";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { getProxyForProvider, withProxyInit } from "@oh-my-pi/pi-ai/utils/proxy";
import { getRetryAfterMsFromHeaders } from "@oh-my-pi/pi-ai/utils/retry-after";
import { OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";
import { MAX_RETRY_TIMER_MS, RATE_LIMIT_RETRY_MIN_MS } from "../../packages/ai/src/utils/retry.ts";
import { isSubscriptionUsageLimit } from "../../packages/ai/src/utils/usage-limit.ts";
import { type Account, type AccountModel, boundedText, isChatSubscription } from "./accounts.ts";
import { CHATGPT_RESPONSES_ENDPOINT, OPENAI_RESPONSES_ENDPOINT } from "./chatgpt-reasoning.ts";
import { AdmissionError } from "./fair-gate.ts";
import type { ToolTimelineDiagnostic } from "./tool-timeline.ts";
import { object, text } from "./wire.ts";

/** One try of a request on one account. The transport reports what it sees; the gateway decides what to do about it. */
export interface Attempt {
	account: Account;
	/** The model OMP serves for this attempt; the gateway picked it together with the account. */
	model: AccountModel;
	codexCacheAffinity?: string;
	codexReasoningEffort?: string;
	chatgptReasoningSource?: boolean;
	replayingChatgptReasoning?: boolean;
	/** Projection decision for this account only, without its request body. */
	toolTimelineDiagnostic?: ToolTimelineDiagnostic;
	/** A cache refresh gets one outbound fetch, regardless of OMP retry or recovery paths. */
	cacheRefresh?: "ready" | "sent";
	/** Admission for each actual inference send, including provider retries. */
	admission?: {
		send(signal: AbortSignal, dispatch: () => Promise<Response>): Promise<Response>;
		limited(delayMs: number): void;
	};
	admissionError?: AdmissionError;
	/** Whether the transport may cut the attempt short so the pool can move on to its next account. */
	failover: boolean;
	controller: AbortController;
	request: Request;
	signal: AbortSignal;
	/** Status and retry hint of the last upstream answer; a request that failed to complete reads as 502. */
	status?: number;
	retryAfter?: string;
	subscriptionLimit?: boolean;
	/** Why the attempt failed when no provider status explains it. */
	failure?: string;
	/** True once the transport aborted the attempt for failover or a local admission refusal. */
	cut: boolean;
	/** True once an answer stands or the attempt was cut; later answers neither cut nor change the decision. */
	isDecided: boolean;
	/** Settles with the decision, or when the request is aborted. */
	decided: PromiseWithResolvers<void>;
	/** Settles with the first successful upstream answer or when the attempt is aborted. */
	prefixReady?: PromiseWithResolvers<void>;
}

const attempts = new AsyncLocalStorage<Attempt>();
const creditLimit = 256 * 1024;
// Different requests can share an abort signal, but only sibling attempts of one request share retry state.
const rateLimits = new WeakMap<Request, { account: Account; retryAt: number; failoverAt: number }>();

export function noteRateLimit(request: Request, account: Account, retryAfterMs = 0): void {
	const now = performance.now();
	const failoverAt = now + RATE_LIMIT_RETRY_MIN_MS;
	const previous = rateLimits.get(request);
	const retryAt = Math.max(failoverAt, now + retryAfterMs, previous?.account === account ? previous.retryAt : 0);
	rateLimits.set(request, { account, retryAt, failoverAt });
}

export async function waitForRateLimitRetry(
	request: Request,
	account: Account,
	signal = request.signal,
): Promise<void> {
	for (;;) {
		signal.throwIfAborted();
		const limited = rateLimits.get(request);
		if (!limited) return;
		const remaining = (limited.account === account ? limited.retryAt : limited.failoverAt) - performance.now();
		if (remaining <= 0) return;
		await sleep(Math.min(Math.ceil(remaining), MAX_RETRY_TIMER_MS), undefined, { signal });
	}
}

/** Creates the attempt record for one try, which ends on caller cancellation or transport abort. */
export function newAttempt(account: Account, model: Model<Api>, failover: boolean, request: Request): Attempt {
	const controller = new AbortController();
	const attempt: Attempt = {
		account,
		model,
		failover,
		controller,
		request,
		signal: AbortSignal.any([request.signal, controller.signal]),
		cut: false,
		isDecided: false,
		decided: Promise.withResolvers<void>(),
	};
	// An aborted request will never be decided by an answer; whoever waits for the decision must not wait for one.
	const settleAborted = () => {
		attempt.decided.resolve();
		attempt.prefixReady?.resolve();
	};
	if (attempt.signal.aborted) settleAborted();
	else attempt.signal.addEventListener("abort", settleAborted, { once: true });
	return attempt;
}

/** Runs `run` so every provider request OMP sends inside it reports to `attempt`. */
export function runAttempt<T>(attempt: Attempt, run: () => T): T {
	return attempts.run(attempt, run);
}

/** The attempt the running provider request belongs to. */
export function currentAttempt(): Attempt {
	const attempt = attempts.getStore();
	if (!attempt) throw new Error("Missing account request context.");
	return attempt;
}

/** Statuses after which another account may serve the request: limits, billing, auth and server failures. */
export function isFailoverStatus(status: number): boolean {
	return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

/**
 * OMP's own transport choice for a model when no `fetch` is supplied (utils/transport-fetch.ts): Claude Code's TLS
 * profile for Anthropic Messages, plain fetch for everything else.
 */
export function defaultTransport(model: Model<Api>): FetchImpl {
	return model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : globalThis.fetch;
}

/** Sends one paced HTTP request, publishing its 429 headers before returning and never following redirects. */
export async function sendPacedHttp(
	send: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
	limited: (delayMs: number) => void,
): Promise<Response> {
	const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
	const response = await send(input, redirect === "error" ? init : { ...init, redirect: "manual" });
	if (response.status === 429) limited(getRetryAfterMsFromHeaders(response.headers) ?? 0);
	if (response.status >= 300 && response.status < 400) {
		void response.body?.cancel().catch(() => {});
		throw new AdmissionError(
			"unavailable",
			"Paced inference endpoints must not redirect. Configure the final inference URL.",
		);
	}
	return response;
}

/**
 * The `fetch` for an account's router. Codex uses the session header for cache routing, but OMP's pi-native
 * gateway does not accept its server-only `parentSessionId`. Share just that header on opted-in worker calls.
 */
export function observingFetch(transport = defaultTransport): FetchImpl {
	return async (input, init) => {
		const attempt = currentAttempt();
		const request = input instanceof Request ? input : undefined;
		const transportSignal = init?.signal ?? request?.signal;
		const signal = transportSignal ? AbortSignal.any([attempt.signal, transportSignal]) : attempt.signal;
		// OMP resolves and refreshes credentials through storage, outside this inference fetch. Discovery has its own
		// transport too. Only POSTs here are new inference sends, regardless of the configured endpoint path.
		const admission = (init?.method ?? request?.method)?.toUpperCase() === "POST" ? attempt.admission : undefined;
		const observeResponse = !attempt.admission || admission !== undefined;
		if (attempt.cacheRefresh === "sent") {
			const error = new Error("Cache refresh cannot retry the provider request.");
			attempt.controller.abort(error);
			throw error;
		}
		let preparing = false;
		let dispatched = false;
		let response: Response;
		try {
			if (attempt.cacheRefresh === "ready") {
				signal.throwIfAborted();
				attempt.cacheRefresh = "sent";
				init = { ...init, signal, redirect: "error" };
			}
			const limited = rateLimits.get(attempt.request);
			// Own-account retries enter the bounded gate queue; a different account still waits the request retry floor.
			if (limited && (admission ? limited.account !== attempt.account : !attempt.admission)) {
				await waitForRateLimitRetry(attempt.request, attempt.account, signal);
			}
			if (attempt.admission) {
				signal.throwIfAborted();
				init = { ...init, signal };
			}
			const send = transport(attempt.model);
			// OMP only supplies standard proxy variables to its own default transport. Our observer
			// replaces that default, and Cowork's HTTPS path needs an explicit proxy to tunnel.
			init = withProxyInit(input, init, getProxyForProvider(attempt.model.provider), "standard");
			preparing = true;
			if (attempt.codexCacheAffinity) {
				const headers = new Headers(init?.headers ?? request?.headers);
				if (headers.has(OPENAI_HEADERS.SESSION_ID)) {
					headers.set(OPENAI_HEADERS.SESSION_ID, attempt.codexCacheAffinity);
					init = { ...init, headers };
				}
			}
			const url = request?.url ?? String(input);
			if (attempt.codexReasoningEffort !== undefined) {
				if (url !== CHATGPT_RESPONSES_ENDPOINT || init?.method !== "POST")
					throw new Error("Discovered reasoning effort requires a ChatGPT Responses request.");
				init = await withCodexEffort(init, attempt.codexReasoningEffort);
			}
			if (attempt.replayingChatgptReasoning) {
				if (url !== OPENAI_RESPONSES_ENDPOINT)
					throw new Error("Encrypted reasoning requires the official OpenAI Responses endpoint.");
				init = { ...init, redirect: "error" };
			}
			response = await (admission
				? admission.send(signal, () => {
						signal.throwIfAborted();
						dispatched = true;
						return sendPacedHttp(send, input, init, admission.limited);
					})
				: send(input, init));
			attempt.chatgptReasoningSource =
				response.ok &&
				!response.redirected &&
				url === CHATGPT_RESPONSES_ENDPOINT &&
				attempt.model.api === "openai-codex-responses" &&
				attempt.model.provider === "openai-codex" &&
				attempt.account.record.kind === "oauth";
		} catch (error) {
			if (admission) {
				attempt.signal.throwIfAborted();
				// OMP's watchdog can expire while queued, before the provider sees a request.
				const refusal =
					!dispatched && signal.aborted
						? new AdmissionError("timeout", "Provider request expired while waiting for broker admission.")
						: error instanceof AdmissionError
							? error
							: undefined;
				if (refusal) {
					attempt.admissionError = refusal;
					attempt.cut = true;
					attempt.isDecided = true;
					attempt.controller.abort(refusal);
					attempt.decided.resolve();
					throw refusal;
				}
			}
			if (!attempt.signal.aborted && observeResponse && preparing) {
				failAttempt(attempt, "provider request failed");
			}
			throw error;
		}
		if (observeResponse) await observe(attempt, response);
		return response;
	};
}

async function withCodexEffort(init: RequestInit, effort: string): Promise<RequestInit> {
	const headers = new Headers(init.headers);
	const compressed = headers.get("content-encoding") === "zstd";
	const body = init.body;
	let json: string;
	if (compressed && body instanceof Uint8Array) json = new TextDecoder().decode(await Bun.zstdDecompress(body));
	else if (!compressed && typeof body === "string") json = body;
	else throw new Error("Unsupported Codex request encoding.");
	const payload = object(JSON.parse(json));
	const reasoning = object(payload.reasoning);
	if (reasoning.effort === effort) return init;
	payload.reasoning = { ...reasoning, effort };
	const encoded = JSON.stringify(payload);
	headers.delete("content-length");
	const updated = compressed ? new Uint8Array(await Bun.zstdCompress(encoded, { level: 3 })) : encoded;
	return { ...init, headers, body: updated };
}

function failAttempt(attempt: Attempt, failure: string): void {
	attempt.status = 502;
	attempt.retryAfter = undefined;
	attempt.subscriptionLimit = false;
	attempt.failure = failure;
	decide(attempt);
}

async function observe(attempt: Attempt, response: Response): Promise<void> {
	attempt.status = response.status;
	attempt.retryAfter = response.headers.get("retry-after") ?? undefined;
	if (response.ok) attempt.prefixReady?.resolve();
	if (response.status === 429) {
		const delayMs = getRetryAfterMsFromHeaders(response.headers);
		noteRateLimit(attempt.request, attempt.account, delayMs);
		if (delayMs !== undefined) attempt.retryAfter = String(Math.ceil(delayMs / 1000));
	}
	attempt.failure = undefined;
	attempt.subscriptionLimit = false;
	if (response.status === 429 && isChatSubscription(attempt.account)) {
		const detail = await boundedText(response.clone(), creditLimit).catch(() => "");
		const envelope = parseJsonBody(detail);
		const error = object(envelope?.error ?? envelope);
		const message = text(error.message) ?? (envelope ? "" : detail);
		const code = text(error.code) ?? text(error.type) ?? "";
		if (isSubscriptionUsageLimit(`${code}: ${message}`, response.headers)) {
			attempt.subscriptionLimit = true;
			attempt.failure = "Subscription usage limit reached.";
			const reset =
				attempt.model.api === "anthropic-messages"
					? Number(response.headers.get("anthropic-ratelimit-unified-reset"))
					: error.resets_at;
			if (typeof reset === "number" && reset * 1000 > Date.now() && reset * 1000 <= 8.64e15)
				attempt.failure += ` Resets at ${new Date(reset * 1000).toISOString()}.`;
		}
	}
	// Anthropic answers an empty credit balance with a 400. It is billing, not a malformed request, so it benches the
	// account like a 402. The clone leaves OMP's copy of the body unread.
	if (response.status === 400 && (await creditExhausted(response.clone()))) {
		attempt.status = 402;
		attempt.retryAfter = "3600";
	}
	decide(attempt);
}

async function creditExhausted(response: Response): Promise<boolean> {
	const detail = await boundedText(response, creditLimit).catch(() => "");
	return /credit balance.*too low|insufficient.*credit/i.test(detail);
}

function decide(attempt: Attempt): void {
	const status = attempt.status!;
	if (attempt.isDecided) return;
	// An ordinary OMP request can recover from auth failure; a cache refresh cannot retry.
	if (!attempt.cacheRefresh && (status === 401 || status === 403)) return;
	attempt.isDecided = true;
	if (
		(attempt.cacheRefresh && status >= 400) ||
		attempt.subscriptionLimit ||
		(attempt.failover && isFailoverStatus(status))
	) {
		attempt.cut = true;
		attempt.controller.abort();
	}
	attempt.decided.resolve();
}
