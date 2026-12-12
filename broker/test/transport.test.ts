import { describe, expect, test } from "bun:test";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Account } from "../src/accounts.ts";
import { AdmissionError } from "../src/fair-gate.ts";
import {
	type Attempt,
	defaultTransport,
	isFailoverStatus,
	newAttempt,
	noteRateLimit,
	observingFetch,
	runAttempt,
	sendPacedHttp,
} from "../src/transport.ts";

const claude = getBundledModels("anthropic").find((model) => model.api === "anthropic-messages")!;
const gpt = getBundledModels("openai").find((model) => model.api === "openai-responses")!;
// The transport only carries the account for its callers; none of these tests reads it.
const account = {} as Account;

/** Sends one request per answer through the observing fetch as `seen`, with the network giving those answers in turn. */
async function observe(seen: Attempt, ...answers: (Response | Error)[]) {
	const queue = [...answers];
	const fetch = observingFetch(() => async () => {
		const answer = queue.shift()!;
		if (answer instanceof Error) throw answer;
		return answer;
	});
	const results: (Response | Error)[] = [];
	for (const _ of answers)
		results.push(
			await runAttempt(seen, () => fetch("http://provider.test/v1", { method: "POST" })).catch((error) => error),
		);
	return results;
}

const inbound = (signal?: AbortSignal) => new Request("https://broker.test/", { signal });
const attempt = (model: Model<Api>, failover: boolean) => newAttempt(account, model, failover, inbound());

describe("default transport", () => {
	test("is OMP's own choice for the model: Claude Code's TLS profile for Anthropic Messages, plain fetch otherwise", () => {
		expect(defaultTransport(claude)).toBe(coworkFetch);
		expect(defaultTransport(gpt)).toBe(globalThis.fetch);
	});
});

describe("observing", () => {
	test("records the status and retry hint of the last answer without cutting a pinned attempt", async () => {
		const seen = attempt(gpt, false);
		await observe(seen, new Response("limit", { status: 429, headers: { "retry-after": "7" } }));
		expect(seen).toMatchObject({ status: 429, retryAfter: "7", cut: false, isDecided: true });
		expect(seen.signal.aborted).toBe(false);
	});

	test("cuts a pool attempt at its first failover status", async () => {
		for (const status of [402, 429, 500, 503, 529]) {
			const seen = attempt(gpt, true);
			seen.prefixReady = Promise.withResolvers<void>();
			await observe(seen, new Response("limit", { status }));
			expect(seen).toMatchObject({ status, cut: true });
			expect(seen.signal.aborted).toBe(true);
			await seen.decided.promise;
			await seen.prefixReady.promise;
		}
	});

	test("lets OMP refresh after a 401 or 403 and decides only on the answer that follows", async () => {
		const seen = attempt(gpt, true);
		await observe(seen, new Response("expired", { status: 401 }));
		expect(seen).toMatchObject({ status: 401, cut: false, isDecided: false });
		await observe(seen, new Response("forbidden", { status: 403 }));
		expect(seen).toMatchObject({ status: 403, cut: false, isDecided: false });
		await observe(seen, new Response("ok", { status: 200 }));
		expect(seen).toMatchObject({ status: 200, cut: false, isDecided: true });
	});

	test("never cuts on a 400, and a decided attempt is not cut by what OMP's recovery meets later", async () => {
		const seen = attempt(gpt, true);
		await observe(seen, new Response("bad", { status: 400 }));
		expect(seen).toMatchObject({ status: 400, cut: false, isDecided: true });
		await observe(seen, new Response("limit", { status: 429, headers: { "retry-after": "5" } }));
		expect(seen).toMatchObject({ status: 429, retryAfter: "5", cut: false });
		expect(seen.signal.aborted).toBe(false);
	});

	test("marks a prefix ready on recovery success, not on the first failover decision", async () => {
		const seen = attempt(gpt, false);
		seen.prefixReady = Promise.withResolvers<void>();
		let ready = false;
		void seen.prefixReady.promise.then(() => {
			ready = true;
		});
		await observe(seen, new Response("retry", { status: 503 }));
		await seen.decided.promise;
		expect(ready).toBe(false);
		await observe(seen, new Response("ok"));
		expect(ready).toBe(true);
	});

	test("reads an empty credit balance as a 402 with an hour's cooldown, and leaves the body readable", async () => {
		const message = "Your credit balance is too low to access the Anthropic API.";
		const seen = attempt(gpt, true);
		const results = await observe(seen, new Response(message, { status: 400 }));
		expect(seen).toMatchObject({ status: 402, retryAfter: "3600", cut: true });
		expect((results[0] as Response).status).toBe(400);
		expect(await (results[0] as Response).text()).toBe(message);
	});

	test("a request that never got an answer reads as a 502 and its error is rethrown as it was", async () => {
		const seen = attempt(gpt, true);
		const failure = new TypeError("connection refused");
		const results = await observe(seen, failure);
		expect(results[0]).toBe(failure);
		expect(seen).toMatchObject({ status: 502, failure: "provider request failed", cut: true });
	});

	test("an abort is not a provider failure", async () => {
		const caller = new AbortController();
		const seen = newAttempt(account, gpt, true, inbound(caller.signal));
		seen.prefixReady = Promise.withResolvers<void>();
		caller.abort();
		await observe(seen, new DOMException("aborted", "AbortError"));
		expect(seen.status).toBeUndefined();
		expect(seen.cut).toBe(false);
		await seen.decided.promise;
		await seen.prefixReady.promise;
	});
});

describe("inference admission", () => {
	test("admits each actual POST, including a retry, without gating HEAD or GET", async () => {
		const seen = attempt(gpt, false);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		seen.admission = {
			send: async (_signal, dispatch) => {
				events.push("admit");
				entered.resolve();
				await release.promise;
				return dispatch();
			},
			limited: () => {
				throw new Error("HEAD must not trigger cooldown");
			},
		};
		const send: FetchImpl = async (input, init) => {
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			events.push(method);
			return new Response(null, { status: method === "HEAD" ? 429 : 200 });
		};
		const fetch = observingFetch(() => send);
		await runAttempt(seen, () => fetch("https://provider.test/", { method: "HEAD" }));
		await runAttempt(seen, () => fetch("https://provider.test/models"));
		expect(seen.status).toBeUndefined();
		const request = new Request("https://provider.test/custom-inference-path", { method: "POST" });
		const first = runAttempt(seen, () => fetch(request));
		await entered.promise;
		expect(events).toEqual(["HEAD", "GET", "admit"]);
		release.resolve();
		await first;
		await runAttempt(seen, () => fetch(request));
		expect(events).toEqual(["HEAD", "GET", "admit", "POST", "admit", "POST"]);
	});

	test("preserves the request retry floor before admitting a different account", async () => {
		const caller = new AbortController();
		const request = inbound(caller.signal);
		const sibling = newAttempt({ ...account }, gpt, false, request);
		noteRateLimit(request, account);
		let starts = 0;
		sibling.admission = {
			send: (_signal, dispatch) => {
				starts++;
				return dispatch();
			},
			limited: () => {},
		};
		const fetch = observingFetch(() => async () => new Response(null));
		const send = runAttempt(sibling, () => fetch("https://provider.test/", { method: "POST" }));
		caller.abort();
		await expect(send).rejects.toThrow();
		expect(starts).toBe(0);
	});

	test("does not apply the retry floor to another request sharing the caller's signal", async () => {
		const caller = new AbortController();
		const first = inbound(caller.signal);
		const second = inbound(caller.signal);
		expect(first.signal).toBe(second.signal);
		await observe(newAttempt(account, gpt, false, first), new Response(null, { status: 429 }));
		const independent = newAttempt({ ...account }, gpt, false, second);
		let started = false;
		independent.admission = {
			send: (_signal, dispatch) => {
				started = true;
				return dispatch();
			},
			limited: () => {},
		};
		const fetch = observingFetch(() => async () => new Response(null));
		const send = runAttempt(independent, () => fetch("https://provider.test/", { method: "POST" }));
		if (!started) caller.abort();
		expect((await send).ok).toBe(true);
	});

	test("cuts on a local refusal without recording a provider failure", async () => {
		const seen = attempt(gpt, false);
		const refusal = new AdmissionError("timeout");
		seen.admission = {
			send: () => Promise.reject(refusal),
			limited: () => {},
		};
		const [error] = await observe(seen, new Error("unexpected provider send"));
		expect(error).toBe(refusal);
		expect(seen).toMatchObject({ admissionError: refusal, cut: true, isDecided: true });
		expect(seen.signal.reason).toBe(refusal);
		expect(seen.status).toBeUndefined();
		expect(seen.failure).toBeUndefined();
		await seen.decided.promise;
	});

	test.each(["caller", "transport"])("removes a waiting send on %s cancellation", async (source) => {
		const caller = new AbortController();
		const transport = new AbortController();
		const seen = newAttempt(account, gpt, false, inbound(caller.signal));
		const queued = Promise.withResolvers<void>();
		seen.admission = {
			send: (signal) =>
				new Promise((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					queued.resolve();
				}),
			limited: () => {},
		};
		const fetch = observingFetch(() => async () => {
			throw new Error("unexpected provider send");
		});
		const result = runAttempt(seen, () =>
			fetch("https://provider.test/", { method: "POST", signal: transport.signal }),
		).catch((error) => error);
		await queued.promise;
		const reason = new DOMException("test cancellation", "AbortError");
		(source === "caller" ? caller : transport).abort(reason);
		const error = await result;
		expect(seen.status).toBeUndefined();
		if (source === "caller") {
			expect(error).toBe(reason);
			expect(seen.admissionError).toBeUndefined();
			expect(seen.cut).toBe(false);
		} else {
			expect(error).toBeInstanceOf(AdmissionError);
			expect(error).toBe(seen.admissionError);
			expect(seen.admissionError?.reason).toBe("timeout");
			expect(seen.cut).toBe(true);
			await seen.decided.promise;
		}
	});

	test.each([307, 308])("does not follow a paced inference redirect (%i)", async (status) => {
		const paths: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				paths.push(path);
				return path === "/inference"
					? new Response("redirect", { status, headers: { location: "/final" } })
					: new Response(null);
			},
		});
		try {
			const seen = attempt(gpt, true);
			seen.admission = { send: (_signal, dispatch) => dispatch(), limited: () => {} };
			const fetch = observingFetch();
			const send = () => fetch(new URL("/inference", server.url), { method: "POST" });
			await expect(runAttempt(seen, send)).rejects.toThrow("Configure the final inference URL");
			expect(paths).toEqual(["/inference"]);
			expect(seen.admissionError?.reason).toBe("unavailable");
			expect(seen.status).toBeUndefined();
			expect(seen.cut).toBe(true);
			expect((await runAttempt(attempt(gpt, false), send)).ok).toBe(true);
			expect(paths).toEqual(["/inference", "/inference", "/final"]);
		} finally {
			await server.stop(true);
		}
	});

	test("keeps an explicitly stricter redirect mode and cancels an unused redirect body", async () => {
		const input = new Request("https://provider.test/", { method: "POST", redirect: "error" });
		const cancelled = Promise.withResolvers<void>();
		const send: FetchImpl = async (request, init) => {
			expect(request).toBe(input);
			expect(init?.redirect ?? input.redirect).toBe("error");
			return new Response(new ReadableStream({ cancel: cancelled.resolve }), { status: 302 });
		};
		await expect(sendPacedHttp(send, input, undefined, () => {})).rejects.toBeInstanceOf(AdmissionError);
		await cancelled.promise;
	});

	test("records a transport timeout after dispatch as a provider failure", async () => {
		const transport = new AbortController();
		const dispatched = Promise.withResolvers<void>();
		const seen = attempt(gpt, true);
		seen.admission = { send: (_signal, dispatch) => dispatch(), limited: () => {} };
		const fetch = observingFetch(
			() => (_input, init) =>
				new Promise((_, reject) => {
					const signal = init!.signal!;
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					dispatched.resolve();
				}),
		);
		const result = runAttempt(seen, () =>
			fetch("https://provider.test/", { method: "POST", signal: transport.signal }),
		).catch((error) => error);
		await dispatched.promise;
		const timeout = new DOMException("test network timeout", "TimeoutError");
		transport.abort(timeout);
		expect(await result).toBe(timeout);
		expect(seen).toMatchObject({ status: 502, failure: "provider request failed", cut: true });
		expect(seen.admissionError).toBeUndefined();
	});

	test("cools at 429 headers before a subscription body arrives and lets the next send enter the gate", async () => {
		const subscription = { provider: "anthropic", record: { kind: "oauth" } } as Account;
		const seen = newAttempt(subscription, claude, false, inbound());
		const entered = Promise.withResolvers<void>();
		const cooled = Promise.withResolvers<number>();
		const body = Promise.withResolvers<void>();
		const hints: number[] = [];
		let starts = 0;
		seen.admission = {
			send: async (_signal, dispatch) => {
				if (++starts === 2) entered.resolve();
				const response = await dispatch();
				if (response.status === 429) expect(hints).toEqual([1234]);
				return response;
			},
			limited: (delayMs) => {
				hints.push(delayMs);
				cooled.resolve(delayMs);
			},
		};
		const fetch = observingFetch(
			() => async () =>
				starts === 1
					? new Response(
							new ReadableStream({
								async pull(controller) {
									await body.promise;
									controller.close();
								},
							}),
							{
								status: 429,
								headers: { "retry-after-ms": "1234" },
							},
						)
					: new Response(null),
		);
		const request = new Request("https://provider.test/v1/messages", { method: "POST" });
		const first = runAttempt(seen, () => fetch(request));
		expect(await cooled.promise).toBe(1234);
		expect(seen.isDecided).toBe(false);
		body.resolve();
		await first;
		expect(hints).toEqual([1234]);
		const second = runAttempt(seen, () => fetch(request));
		await entered.promise;
		expect((await second).ok).toBe(true);
	});
});

test("failover covers limits, billing, auth and server failures, and nothing a caller caused", () => {
	for (const status of [401, 402, 403, 429, 500, 502, 503, 504, 529]) expect(isFailoverStatus(status)).toBe(true);
	for (const status of [200, 400, 404, 413, 422]) expect(isFailoverStatus(status)).toBe(false);
});
