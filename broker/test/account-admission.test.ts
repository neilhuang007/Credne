// Exercises configured broker admission against loopback providers.
import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { object } from "../src/wire.ts";
import {
	accountKey,
	anthropicReply,
	apiKey,
	callToken,
	fakeUpstream,
	type Harness,
	harness,
	piBody,
	piEvents,
	piHeaders,
	piText,
	refusal,
	responsesReply,
	subscription,
	type UpstreamCall,
} from "./fixtures.ts";

const claude = "claude-test";
const pinned = (id: string) => `a.${accountKey(id)}`;

async function loadLimits(h: Harness, entries: string): Promise<void> {
	await writeFile(
		join(h.home, "config.yaml"),
		`routing:\n  retry: { request-retry: 0 }\n  account-limits:\n${entries}\n`,
		{ mode: 0o600 },
	);
	await h.accounts.load();
}

function send(h: Harness, target: string, body: string, signal: AbortSignal, path = "/pi/stream"): Promise<Response> {
	return h.gateway.execute(
		new Request("http://gateway-test", {
			method: "POST",
			headers: piHeaders("broker-token"),
			body,
			// The HTTP service gives each request its own signal; so do direct gateway calls on Bun.
			signal: AbortSignal.any([signal]),
		}),
		target,
		path,
	);
}

function refresh(h: Harness, id: string, signal: AbortSignal): Promise<Response> {
	const body = piBody(claude, "refresh", {
		options: { maxTokens: 1, statefulResponses: false, cacheRetention: "short" },
	});
	return send(h, pinned(id), body, signal, "/pi/cache-refresh");
}

async function answer(pending: Promise<Response>): Promise<string> {
	const response = await pending;
	expect(response.status).toBe(200);
	return piText(await piEvents(response));
}

function heldReply(reply: Response, release: Promise<void>): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(": blocked fixture stream\n\n"));
			},
			async pull(controller) {
				await release;
				controller.enqueue(new Uint8Array(await reply.arrayBuffer()));
				controller.close();
			},
		}),
		{ headers: reply.headers },
	);
}

async function within<T>(promise: Promise<T>, detail: string): Promise<T> {
	let timer: Timer | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out waiting for ${detail}`)), 2000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

test("ten concurrent sessions get independently paced upstream starts on two configured accounts", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const upstream = fakeUpstream((call) => {
		if (!call.body.includes("hold the first stream")) return anthropicReply();
		entered.resolve();
		return heldReply(anthropicReply(), release.promise);
	});
	const h = await harness(upstream.origin);
	try {
		await h.add("slow", "claude-api", apiKey("slow-key"), [claude]);
		await h.add("fast", "claude-api", apiKey("fast-key"), [claude]);
		await loadLimits(
			h,
			`    slow: { requests-per-minute: 400, max-concurrency: 1 }
    fast: { requests-per-minute: 600 }`,
		);
		const run = (id: string, session: number, text: string) =>
			answer(
				send(
					h,
					pinned(id),
					piBody(claude, `${id}-${session}`, {
						context: { messages: [{ role: "user", content: text, timestamp: 1 }] },
					}),
					abort.signal,
				),
			);
		const first = run("slow", 0, "hold the first stream");
		void first.catch(() => {});
		await within(entered.promise, "the first slow-account request");
		const slow = Promise.all(Array.from({ length: 4 }, (_, i) => run("slow", i + 1, `slow ${i + 1}`)));
		void slow.catch(() => {});
		const fast = Promise.all(Array.from({ length: 5 }, (_, i) => run("fast", i, `fast ${i}`)));
		expect(await within(fast, "all five fast sessions while the slow stream is held")).toEqual(
			Array(5).fill("Done."),
		);
		expect(upstream.calls.filter((call) => callToken(call) === "slow-key")).toHaveLength(1);
		release.resolve();
		expect(await within(Promise.all([first, slow]), "all five slow sessions")).toEqual([
			"Done.",
			Array(4).fill("Done."),
		]);
		expect(upstream.calls).toHaveLength(10);
		const slowStats = h.accounts.accounts.get("slow")?.admission;
		expect(slowStats?.sends).toBe(5);
		// Admission wait must include the contention, not just the cost of acquiring an idle slot.
		expect(slowStats?.waitMs ?? 0).toBeGreaterThan(100);
		expect(h.accounts.accounts.get("fast")?.admission?.sends).toBe(5);
		for (const [token, interval] of [
			["slow-key", 150],
			["fast-key", 100],
		] as const) {
			const starts = upstream.calls.filter((call) => callToken(call) === token).map((call) => call.receivedAt);
			expect(starts).toHaveLength(5);
			// Loopback arrival is slightly later than acquisition; allow jitter, not bursts.
			for (let i = 1; i < starts.length; i++)
				expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(interval - 30);
		}
	} finally {
		release.resolve();
		abort.abort();
		await h.close();
		await upstream.server.stop(true);
	}
});

test("a cancelled request leaves the queue, and a busy cache refresh skips without benching chat", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const cancel = new AbortController();
	const upstream = fakeUpstream(() => {
		if (upstream.calls.length !== 1) return anthropicReply();
		entered.resolve();
		return heldReply(anthropicReply(), release.promise);
	});
	const h = await harness(upstream.origin);
	try {
		const account = await h.add("chat", "claude-api", apiKey("chat-key"), [claude]);
		await loadLimits(h, "    chat: { requests-per-minute: 600, max-concurrency: 1 }");
		const target = pinned("chat");
		const first = answer(send(h, target, piBody(claude, "first"), abort.signal));
		void first.catch(() => {});
		await within(entered.promise, "the active chat stream");
		const cancelled = send(
			h,
			target,
			piBody(claude, "cancelled", { context: { systemPrompt: ["this must not reach the provider"] } }),
			cancel.signal,
		);
		const cancellation = cancelled.catch((error: unknown) => error);
		const skipped = await within(
			refresh(h, "chat", abort.signal),
			"refresh refusal without releasing the chat stream",
		);
		expect(skipped.status).toBe(503);
		expect(await skipped.text()).toContain("Cache refresh skipped");
		expect(upstream.calls).toHaveLength(1);
		expect(account.cooldown).toBe(0);
		expect(account.lastStatus).toBeUndefined();
		cancel.abort();
		expect(await within(cancellation, "the pending request's cancellation")).toMatchObject({ name: "AbortError" });
		release.resolve();
		expect(await within(first, "the held chat stream")).toBe("Done.");
		expect(await within(answer(send(h, target, piBody(claude, "next"), abort.signal)), "the next chat")).toBe(
			"Done.",
		);
		expect(upstream.calls.map(callToken)).toEqual(["chat-key", "chat-key"]);
		expect(upstream.calls.some((call) => call.body.includes("this must not reach the provider"))).toBe(false);
	} finally {
		release.resolve();
		abort.abort();
		cancel.abort();
		await h.close();
		await upstream.server.stop(true);
	}
});

function codexBody(call: UpstreamCall): string {
	const body =
		call.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(call.bytes).toString("utf8") : call.body;
	// OMP assigns a fresh turn ID on each request, including in nested JSON metadata.
	const turnId = object(object(JSON.parse(body)).client_metadata).turn_id;
	expect(turnId).toEqual(expect.any(String));
	return body.replaceAll(String(turnId), "<turn-id>");
}

test("simultaneous cold Codex siblings share the account and session cache key without changing the body", async () => {
	const model = "gpt-5.4";
	const prefix = "shared-cold-prefix";
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	const upstream = fakeUpstream(async () => {
		if (upstream.calls.length === 2) entered.resolve();
		await release.promise;
		return responsesReply(model);
	});
	const h = await harness(upstream.origin, (request) =>
		request.url === "https://chatgpt.com/backend-api/codex/responses"
			? fetch(new Request(`${upstream.origin}/backend-api/codex/responses`, request))
			: new Response(null, { status: 404 }),
	);
	const tokens = new Map<string, string>();
	try {
		for (const id of ["one", "two"]) {
			const claims = { "https://api.openai.com/auth": { chatgpt_account_id: id } };
			const token = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
			tokens.set(token, id);
			await h.add(id, "codex", subscription(token), [model]);
		}
		await loadLimits(h, "    one: { requests-per-minute: 600 }\n    two: { requests-per-minute: 600 }");
		const body = (worker: string, optedIn: boolean) =>
			piBody(model, worker, {
				context: { messages: [{ role: "user", content: worker, timestamp: 1 }] },
				options: { promptCacheKey: prefix, cacheRetention: "short", statefulResponses: false },
				...(optedIn ? { cacheAffinity: "shared-prefix" } : {}),
			});
		const workers = ["worker-a", "worker-b"];
		const responses = Promise.all(workers.map((worker) => send(h, "p.codex", body(worker, true), abort.signal)));
		void responses.catch(() => {});
		await within(entered.promise, "both sibling starts before either upstream answer");
		const siblings = [...upstream.calls];
		const token = callToken(siblings[0]);
		const chosen = tokens.get(token);
		if (!chosen) throw new Error("Expected one of the configured Codex accounts");
		expect(siblings.map(callToken)).toEqual([token, token]);
		expect(siblings.map((call) => call.headers.get("session-id"))).toEqual([prefix, prefix]);
		expect(siblings.map((call) => call.headers.get("x-client-request-id")).sort()).toEqual(workers);
		expect(siblings[0].headers.get("thread-id")).not.toBe(siblings[1].headers.get("thread-id"));
		release.resolve();
		const routed = await responses;
		for (const result of routed) {
			expect(result.headers.get("x-credne-account")).toBe(accountKey(chosen));
			expect(piText(await piEvents(result))).toBe("Done");
		}
		for (const worker of workers) {
			const sibling = siblings.find((call) => call.headers.get("x-client-request-id") === worker)!;
			expect(JSON.parse(codexBody(sibling)).prompt_cache_key).toBe(prefix);
			expect(await answer(send(h, pinned(chosen), body(worker, false), abort.signal))).toBe("Done");
			const reference = upstream.calls.at(-1)!;
			expect(reference.headers.get("session-id")).toBe(worker);
			expect(sibling.headers.get("thread-id")).toBe(reference.headers.get("thread-id"));
			expect(codexBody(sibling)).toBe(codexBody(reference));
		}
	} finally {
		release.resolve();
		abort.abort();
		await h.close();
		await upstream.server.stop(true);
	}
});

test("a cold prefix keeps its pending account through provider retry and becomes sticky on success", async () => {
	const retryEntered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	let firstSends = 0;
	const upstream = fakeUpstream(async (call) => {
		if (call.body.includes("first worker")) {
			if (++firstSends === 1) return refusal(500, "Temporary fixture failure", { "retry-after-ms": "1" });
			retryEntered.resolve();
			await release.promise;
		} else if (call.body.includes("reject worker")) {
			// This sibling uses the pending choice but cannot establish durable affinity itself.
			return refusal(400, "Fixture request rejected");
		}
		return anthropicReply();
	});
	const h = await harness(upstream.origin);
	try {
		await h.add("warm", "claude-api", apiKey("warm-key"), [claude]);
		const spare = await h.add("spare", "claude-api", apiKey("spare-key"), [claude], { disabled: true });
		await loadLimits(h, "    warm: { requests-per-minute: 600 }\n    spare: { requests-per-minute: 600 }");
		const run = (worker: string, prefix: "a" | "b" | null = "a") =>
			send(
				h,
				"p.claude",
				piBody(claude, worker.replaceAll(" ", "-"), {
					context: { messages: [{ role: "user", content: worker, timestamp: 1 }] },
					options: { cacheRetention: "short" },
					...(prefix && {
						cacheAffinity: "anthropic-shared-prefix",
						cacheAffinityKey: `subagent-${prefix.repeat(48)}`,
					}),
				}),
				abort.signal,
			);
		let firstAnswered = false;
		const first = run("first worker").then((response) => {
			firstAnswered = true;
			return response;
		});
		void first.catch(() => {});
		await within(retryEntered.promise, "same-account retry");
		await h.accounts.mutate(spare, "enable");
		// The pool's next round-robin choice is spare, but the prefix has a pending warm choice.
		const sibling = await within(run("concurrent reject worker"), "the sibling while the retry is held");
		expect((await piEvents(sibling)).at(-1)).toMatchObject({ type: "error" });
		expect(upstream.calls.map(callToken)).toEqual(["warm-key", "warm-key", "warm-key"]);
		expect(firstAnswered).toBe(false);
		release.resolve();
		expect(await within(answer(first), "the successful retry")).toBe("Done.");
		// Spend the round-robin turn that would choose warm so the next worker would otherwise choose spare.
		expect(await answer(run("unrelated turn", null))).toBe("Done.");
		const hot = await run("later worker");
		expect(hot.headers.get("x-credne-account")).toBe(accountKey("warm"));
		expect(piText(await piEvents(hot))).toBe("Done.");
		// A different prefix that only gets a rejection must release its choice, not remember it.
		const rejected = await run("terminal reject worker", "b");
		expect((await piEvents(rejected)).at(-1)).toMatchObject({ type: "error" });
		const afterRejection = await run("after rejection", "b");
		expect(afterRejection.headers.get("x-credne-account")).toBe(accountKey("spare"));
		expect(piText(await piEvents(afterRejection))).toBe("Done.");
		expect(upstream.calls.map(callToken)).toEqual([...Array(6).fill("warm-key"), "spare-key"]);
	} finally {
		release.resolve();
		abort.abort();
		await h.close();
		await upstream.server.stop(true);
	}
});

test("an upstream 429 blocks peers sharing the configured budget but not an independent budget", async () => {
	const abort = new AbortController();
	const cancel = new AbortController();
	const upstream = fakeUpstream((call) =>
		callToken(call) === "limited-key"
			? refusal(429, "Rate limited", { "retry-after": "30", "x-should-retry": "false" })
			: anthropicReply(),
	);
	const h = await harness(upstream.origin);
	try {
		for (const id of ["limited", "peer", "independent"]) await h.add(id, "claude-api", apiKey(`${id}-key`), [claude]);
		await loadLimits(
			h,
			`    limited: { requests-per-minute: 60000, shared-budget: organization }
    peer: { requests-per-minute: 60000, shared-budget: organization }
    independent: { requests-per-minute: 60000 }`,
		);
		expect(await answer(send(h, pinned("peer"), piBody(claude, "before"), abort.signal))).toBe("Done.");
		const limited = await within(
			send(h, pinned("limited"), piBody(claude, "limit"), abort.signal),
			"the rate-limit reply",
		);
		if (limited.ok) expect((await piEvents(limited)).at(-1)).toMatchObject({ type: "error" });
		else {
			expect(limited.status).toBe(429);
			await limited.text();
		}
		const pending = send(h, pinned("peer"), piBody(claude, "blocked-peer"), cancel.signal);
		const cancellation = pending.catch((error: unknown) => error);
		expect(
			await within(
				answer(send(h, pinned("independent"), piBody(claude, "unblocked"), abort.signal)),
				"the independent budget",
			),
		).toBe("Done.");
		expect(upstream.calls.map(callToken)).toEqual(["peer-key", "limited-key", "independent-key"]);
		cancel.abort();
		expect(await within(cancellation, "the blocked peer's cancellation")).toMatchObject({ name: "AbortError" });
		const skipped = await within(refresh(h, "peer", abort.signal), "refresh refusal on the paused budget");
		expect(skipped.status).toBe(503);
		expect(await skipped.text()).toContain("Cache refresh skipped");
		const peer = h.accounts.accounts.get("peer");
		expect(peer?.cooldown).toBe(0);
		expect(peer?.lastStatus).toBeUndefined();
		expect(upstream.calls).toHaveLength(3);
		expect(h.accounts.accounts.get("limited")?.admission).toMatchObject({ sends: 1, rateLimitEvents: 1 });
		expect(peer?.admission).toMatchObject({ sends: 1, rateLimitEvents: 0 });
		expect(h.accounts.accounts.get("independent")?.admission).toMatchObject({ sends: 1, rateLimitEvents: 0 });
	} finally {
		abort.abort();
		cancel.abort();
		await h.close();
		await upstream.server.stop(true);
	}
});
