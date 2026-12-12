import { isRateLimitErrorMessage, MAX_RETRY_TIMER_MS, RATE_LIMIT_RETRY_MIN_MS } from "./retry.ts";
import { isSubscriptionUsageLimit } from "./usage-limit.ts";

const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

interface ProviderRetryOptions {
	maxRetries?: number;
	maxRetryDelayMs?: number;
	signal?: AbortSignal;
	/** HTTP statuses that fail at once although the default policy would retry them. */
	noRetryStatuses?: readonly number[];
}

interface ProviderError extends Error {
	status: number | undefined;
	headers: Headers | undefined;
}

function isProviderError(error: unknown): error is ProviderError {
	if (!(error instanceof Error) || !("status" in error) || !("headers" in error)) return false;
	return (
		(error.status === undefined || typeof error.status === "number") &&
		(error.headers === undefined || error.headers instanceof Headers)
	);
}

/** Mirrors the pinned OpenAI/Anthropic SDK retry policy; review when either SDK is upgraded. */
function isRetryableProviderError(error: ProviderError): boolean {
	const shouldRetry = error.headers?.get("x-should-retry");
	if (shouldRetry === "true") return true;
	if (shouldRetry === "false") return false;

	if (error.status === undefined) return true;
	return (
		error.status === 408 ||
		error.status === 409 ||
		error.status === 429 ||
		(typeof error.status === "number" && error.status >= 500)
	);
}

function validateServerRetryDelayMs(
	delayMs: number,
	maxRetryDelayMs: number | undefined,
	error: ProviderError,
): number {
	const cap = maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	const maxDelayMs = error.status === 429 ? Math.min(cap > 0 ? cap : MAX_RETRY_TIMER_MS, MAX_RETRY_TIMER_MS) : cap;
	if (maxDelayMs > 0 && delayMs > maxDelayMs) {
		const message = `Server requested ${Math.ceil(delayMs / 1000)}s retry delay (max: ${Math.ceil(maxDelayMs / 1000)}s). ${error.message}`;
		throw new Error(error.status === 429 ? `HTTP 429: ${message}; retry-after-ms=${Math.ceil(delayMs)}` : message);
	}
	return delayMs;
}

/** Reads the provider's retry delay from millisecond, seconds, or HTTP date headers. */
export function getServerRetryDelayMs(headers: Headers | undefined): number | undefined {
	const retryAfterMs = headers?.get("retry-after-ms");
	if (retryAfterMs) {
		const value = Number.parseFloat(retryAfterMs);
		if (Number.isFinite(value)) return value;
	}

	const retryAfter = headers?.get("retry-after");
	if (retryAfter) {
		const seconds = Number.parseFloat(retryAfter);
		const delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
		if (Number.isFinite(delayMs)) return delayMs;
	}
	return undefined;
}

function getRetryDelayMs(error: ProviderError, retryIndex: number, maxRetryDelayMs: number | undefined): number {
	const serverDelayMs = getServerRetryDelayMs(error.headers);
	const delayMs =
		serverDelayMs === undefined
			? Math.min(0.5 * 2 ** retryIndex, 8) * 1000 * (1 - Math.random() * 0.25)
			: validateServerRetryDelayMs(serverDelayMs, maxRetryDelayMs, error);
	return error.status === 429 ? Math.max(RATE_LIMIT_RETRY_MIN_MS, delayMs) : delayMs;
}

function createAbortError(): Error {
	const error = new Error("Request aborted");
	error.name = "AbortError";
	return error;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(createAbortError());
			return;
		}

		const onAbort = () => {
			clearTimeout(timeout);
			reject(createAbortError());
		};
		const timeout = setTimeout(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Reproduce the retry behavior used by the OpenAI and Anthropic SDKs while making
 * their backoff sleep interruptible. Their built-in retry timers ignore the
 * request AbortSignal, so callers must invoke the SDK with `maxRetries: 0` and
 * wrap the request with this helper. Provider-requested delays above
 * `maxRetryDelayMs` fail immediately (60 seconds by default); set it to zero to
 * disable the limit. A retried HTTP 429 always waits at least 15 seconds.
 */
export async function retryProviderRequest<T>(
	request: () => Promise<T>,
	options: ProviderRetryOptions = {},
): Promise<T> {
	const maxRetries = options.maxRetries ?? 0;
	let retriesRemaining = maxRetries;

	for (;;) {
		try {
			// Each retry is a fresh SDK request, so X-Stainless-Retry-Count remains zero.
			return await request();
		} catch (error) {
			if (options.signal?.aborted) throw createAbortError();
			if (!isProviderError(error)) throw error;
			if (error.status === 429 && isSubscriptionUsageLimit(error.message, error.headers)) {
				if (isSubscriptionUsageLimit(error.message)) throw error;
				throw new Error(`Subscription usage limit reached: ${error.message}`, { cause: error });
			}
			if (
				!isRetryableProviderError(error) ||
				(error.status !== undefined && options.noRetryStatuses?.includes(error.status))
			)
				throw error;
			if (retriesRemaining <= 0) {
				if (error.status === 429) {
					const message = isRateLimitErrorMessage(error.message) ? error.message : `HTTP 429: ${error.message}`;
					const serverDelayMs = getServerRetryDelayMs(error.headers);
					if (serverDelayMs !== undefined && serverDelayMs > 0) {
						throw Object.assign(
							new Error(`${message}; retry-after-ms=${Math.ceil(serverDelayMs)}`, { cause: error }),
							{
								status: error.status,
								headers: error.headers,
							},
						);
					}
					error.message = message;
				}
				throw error;
			}

			const retryIndex = maxRetries - retriesRemaining;
			retriesRemaining--;
			await abortableSleep(getRetryDelayMs(error, retryIndex, options.maxRetryDelayMs), options.signal);
		}
	}
}
