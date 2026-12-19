import { describe, expect, it, vi } from "vitest";
import { parseClassifierUsage } from "../src/api/classifier-shared.ts";
import { classify } from "../src/api/typesafe-system-one.ts";
import type { ClassifierContext, ClassifierModel } from "../src/types.ts";

const model: ClassifierModel<"typesafe-system-one"> = {
	type: "classifier",
	id: "jev-latest",
	name: "Jev",
	api: "typesafe-system-one",
	provider: "typesafe",
	baseUrl: "https://api.typesafe.ai/v1/",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 64000,
};

const context: ClassifierContext = {
	state: { text: "The deployment succeeded, thank you." },
	questions: {
		category: {
			type: "choice",
			instructions: "Classify the message",
			criteria: { success: "Successful", failure: "Failed" },
		},
		satisfaction: {
			type: "score",
			instructions: "Score satisfaction",
			criteria: ["low", "neutral", "high"],
		},
		approved: {
			type: "bool",
			instructions: "Does the user approve?",
			criteria: { true: "Approval", false: "No approval" },
		},
	},
};

const wireAnswers = {
	category: {
		type: "choice",
		choice: "success",
		probabilities: { success: 0.9, failure: 0.1 },
		confidence: 0.8,
	},
	satisfaction: { type: "score", score: 2, confidence: 0.7 },
	approved: { type: "noul", noul: 0.95 },
};

describe("TypeSafe System One", () => {
	it("preserves null descriptions for choices already labeled in the document", async () => {
		const criteria = { L000: null, L001: null };
		const result = await classify(
			model,
			{
				state: { document: "L000| ready\nL001| complete" },
				questions: { where: { type: "choice", instructions: "Which line shows completion?", criteria } },
			},
			{
				apiKey: "secret",
				fetch: async (_input, init) => {
					expect(JSON.parse(String(init?.body)).questions.where.criteria).toEqual(criteria);
					return Response.json({
						answers: { where: { type: "choice", choice: "L001", probabilities: { L001: 1 }, confidence: 1 } },
					});
				},
			},
		);
		expect(result.answers.where).toMatchObject({ type: "choice", choice: "L001" });
	});

	it("maps public bool questions and answers to TypeSafe noul values", async () => {
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const payload = JSON.parse(String(init?.body)) as {
				model: string;
				questions: Record<string, { type: string }>;
			};
			expect(payload.model).toBe("jev-latest");
			expect(payload.questions.category?.type).toBe("choice");
			expect(payload.questions.satisfaction?.type).toBe("score");
			expect(payload.questions.approved?.type).toBe("noul");
			// System One has no temperature field; the option is ignored.
			expect(payload).not.toHaveProperty("temperature");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
			return Response.json({ answers: wireAnswers });
		});

		const result = await classify(model, context, { apiKey: "secret", fetch, temperature: 1.5 });
		const pricedResult = await classify({ ...model, cost: { ...model.cost, input: 0.042 } }, context, {
			apiKey: "secret",
			fetch: async () => Response.json({ answers: wireAnswers, usage: { input_tokens: 308, output_tokens: 23 } }),
		});

		expect(fetch).toHaveBeenCalledOnce();
		expect(String(fetch.mock.calls[0]?.[0])).toBe("https://api.typesafe.ai/v1/systemone");
		expect(result.stopReason).toBe("stop");
		expect(result.answers.approved).toEqual({ type: "bool", probability: 0.95 });
		expect(result.answers.category).toMatchObject({ type: "choice", choice: "success" });
		// A score answer without per-level probabilities leaves the field unset.
		expect(result.answers.satisfaction).toEqual({ type: "score", score: 2, confidence: 0.7 });
		expect(result.answers.satisfaction).not.toHaveProperty("probabilities");
		expect(result.usage).toBeUndefined();
		expect(pricedResult.usage).toMatchObject({ input: 308, output: 23, totalTokens: 331 });
		expect(pricedResult.usage?.cost.total).toBeCloseTo(0.000012936, 12);
		expect(pricedResult.usage?.cost.totalFromProvider).toBe(false);
	});

	it.each([0, 0.003])("uses a reported charge of %s without replacing catalog components", async (cost) => {
		const result = await classify({ ...model, cost: { ...model.cost, input: 2, output: 4 } }, context, {
			apiKey: "secret",
			fetch: async () =>
				Response.json({ answers: wireAnswers, usage: { input_tokens: 100, output_tokens: 20, cost } }),
		});

		expect(result.usage?.cost).toMatchObject({ total: cost, totalFromProvider: true });
		expect(result.usage?.cost.input).toBeCloseTo(0.0002, 12);
		expect(result.usage?.cost.output).toBeCloseTo(0.00008, 12);
	});

	it.each(["-1", "null", '"0.1"', "1e400"])("keeps the estimate for invalid wire cost %s", async (cost) => {
		const result = await classify({ ...model, cost: { ...model.cost, input: 2 } }, context, {
			apiKey: "secret",
			// Use raw JSON so a number beyond the finite range survives serialization.
			fetch: async () =>
				new Response(`{"answers":${JSON.stringify(wireAnswers)},"usage":{"input_tokens":100,"cost":${cost}}}`),
		});

		expect(result.stopReason).toBe("stop");
		expect(result.usage?.cost.total).toBeCloseTo(0.0002, 12);
		expect(result.usage?.cost.totalFromProvider).toBe(false);
	});

	it.each(["openai-decisions", "cloudflare-workers-ai-system-one"])("keeps catalog pricing for %s", (api) => {
		const usage = parseClassifierUsage(
			{ input_tokens: 100, cost: 0.3 },
			{ ...model, api, cost: { ...model.cost, input: 2 } },
		);
		expect(usage?.cost.totalFromProvider).toBe(false);
		expect(usage?.cost.total).toBeCloseTo(0.0002, 12);
	});

	it("reports the per-level probabilities of a score answer, lowest level first", async () => {
		// TypeSafe keys the probabilities of a score answer by level number, as a string.
		const satisfaction = {
			type: "score",
			score: 1.43,
			confidence: 0.35,
			probabilities: { "2": 0.43, "0": 0, "1": 0.57 },
		};
		const result = await classify(model, context, {
			apiKey: "secret",
			fetch: async () => Response.json({ answers: { ...wireAnswers, satisfaction } }),
		});
		const incomplete = await classify(model, context, {
			apiKey: "secret",
			fetch: async () =>
				Response.json({
					answers: { ...wireAnswers, satisfaction: { ...satisfaction, probabilities: { "0": 0.5, "1": 0.5 } } },
				}),
		});

		expect(result.answers.satisfaction).toEqual({
			type: "score",
			score: 1.43,
			confidence: 0.35,
			probabilities: [0, 0.57, 0.43],
		});
		// A level without a probability is a malformed answer, as for a choice.
		expect(incomplete.stopReason).toBe("error");
	});

	it("posts OpenRouter System One requests to its TypeSafe-compatible endpoint", async () => {
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			expect(JSON.parse(String(init?.body))).toMatchObject({ model: "typesafe/jev-1.13", state: context.state });
			// Response shape observed from the live OpenRouter endpoint.
			return Response.json({
				id: "gen-dec-1",
				provider: "TypeSafe",
				answers: wireAnswers,
				usage: { input_tokens: 308, output_tokens: 23, cost: 0.000012936 },
			});
		});
		const openRouterModel = {
			...model,
			id: "typesafe/jev-1.13",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			cost: { ...model.cost, input: 0.042 },
		};

		const result = await classify(openRouterModel, context, { apiKey: "secret", fetch });

		expect(String(fetch.mock.calls[0]?.[0])).toBe("https://openrouter.ai/api/v1/systemone");
		expect(result.stopReason).toBe("stop");
		expect(result.answers.approved).toEqual({ type: "bool", probability: 0.95 });
		expect(result.usage?.cost.totalFromProvider).toBe(true);
		expect(result.usage?.cost.total).toBeCloseTo(0.000012936, 12);
	});

	it("rejects models for other classifier APIs", async () => {
		const fetch = vi.fn(async () => Response.json({ answers: wireAnswers }));
		const result = await classify({ ...model, api: "cloudflare-workers-ai-system-one" }, context, {
			apiKey: "secret",
			fetch,
		});

		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Unsupported classifier API: cloudflare-workers-ai-system-one");
	});

	it("rejects image input for text-only models before sending", async () => {
		const fetch = vi.fn(async () => Response.json({ answers: wireAnswers }));
		const result = await classify(
			model,
			{ ...context, images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] },
			{ apiKey: "secret", fetch },
		);

		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("System One API does not support image input for jev-latest");
	});

	it("sends images to TypeSafe as assets with the opt-in header", async () => {
		const requests: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			requests.push({
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
				headers: new Headers(init?.headers),
			});
			return Response.json({ answers: wireAnswers });
		});
		const imageModel = { ...model, input: ["text", "image"] as ("text" | "image")[] };

		const result = await classify(
			imageModel,
			{
				...context,
				images: [
					{ type: "image", data: "cG5n", mimeType: "image/png" },
					{ type: "image", data: "anBlZw==", mimeType: "image/jpeg" },
				],
			},
			{ apiKey: "secret", fetch },
		);
		const withoutImages = await classify(imageModel, context, { apiKey: "secret", fetch });

		expect(result.stopReason).toBe("stop");
		expect(requests[0]?.body).toMatchObject({
			state: ["<image-1>", "<image-2>", context.state],
			assets: {
				"<image-1>": { type: "image", format: "png", data_base64: "cG5n" },
				"<image-2>": { type: "image", format: "jpeg", data_base64: "anBlZw==" },
			},
		});
		expect(requests[0]?.headers.get("typesafe-danger-zone-images")).toBe("true");
		// Requests without images keep the plain state and send no opt-in header.
		expect(withoutImages.stopReason).toBe("stop");
		expect(requests[1]?.body.state).toEqual(context.state);
		expect(requests[1]?.body).not.toHaveProperty("assets");
		expect(requests[1]?.headers.has("typesafe-danger-zone-images")).toBe(false);
	});

	it("rejects image formats TypeSafe does not accept before sending", async () => {
		const fetch = vi.fn(async () => Response.json({ answers: wireAnswers }));
		const result = await classify(
			{ ...model, input: ["text", "image"] },
			{ ...context, images: [{ type: "image", data: "d2VicA==", mimeType: "image/webp" }] },
			{ apiKey: "secret", fetch },
		);

		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("System One API accepts PNG and JPEG images for jev-latest, got image/webp");
	});

	it("sends images to OpenRouter as image_url parts in the state", async () => {
		const requests: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			requests.push({
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
				headers: new Headers(init?.headers),
			});
			return Response.json({ answers: wireAnswers });
		});
		const openRouterModel: ClassifierModel<"typesafe-system-one"> = {
			...model,
			id: "typesafe/jev-1.14",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			input: ["text", "image"],
		};

		const result = await classify(
			openRouterModel,
			{ ...context, images: [{ type: "image", data: "cG5n", mimeType: "image/png" }] },
			{ apiKey: "secret", fetch },
		);

		expect(result.stopReason).toBe("stop");
		// OpenRouter answers 200 for `assets` but drops them, and rejects a top-level `images` list.
		expect(requests[0]?.body).toEqual({
			model: "typesafe/jev-1.14",
			state: [{ type: "image_url", image_url: { url: "data:image/png;base64,cG5n" } }, context.state],
			questions: expect.any(Object),
		});
		expect(requests[0]?.headers.has("typesafe-danger-zone-images")).toBe(false);
	});

	it.each([
		["OpenRouter behind a proxy", { provider: "openrouter", baseUrl: "https://proxy.example.com/v1" }],
		["a regional OpenRouter endpoint", { provider: "custom", baseUrl: "https://us.openrouter.ai/api/v1" }],
		[
			"a proxy declared through compat",
			{
				provider: "custom",
				baseUrl: "https://proxy.example.com/v1",
				compat: { imageInput: "state-image-urls" as const, sendImageOptInHeader: false },
			},
		],
	])("sends OpenRouter's image form to %s", async (_name, overrides) => {
		const requests: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			requests.push({
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
				headers: new Headers(init?.headers),
			});
			return Response.json({ answers: wireAnswers });
		});

		const result = await classify(
			{ ...model, id: "typesafe/jev-1.14", input: ["text", "image"], ...overrides },
			{ ...context, images: [{ type: "image", data: "cG5n", mimeType: "image/png" }] },
			{ apiKey: "secret", fetch },
		);

		expect(result.stopReason).toBe("stop");
		expect(requests[0]?.body.state).toEqual([
			{ type: "image_url", image_url: { url: "data:image/png;base64,cG5n" } },
			context.state,
		]);
		expect(requests[0]?.body).not.toHaveProperty("assets");
		expect(requests[0]?.headers.has("typesafe-danger-zone-images")).toBe(false);
	});

	it("lets compat override detected image settings per field", async () => {
		const requests: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			requests.push({
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
				headers: new Headers(init?.headers),
			});
			return Response.json({ answers: wireAnswers });
		});

		// Only the header is overridden; the detected `assets` form stays.
		await classify(
			{ ...model, input: ["text", "image"], compat: { sendImageOptInHeader: false } },
			{ ...context, images: [{ type: "image", data: "cG5n", mimeType: "image/png" }] },
			{ apiKey: "secret", fetch },
		);

		expect(requests[0]?.body).toHaveProperty("assets");
		expect(requests[0]?.headers.has("typesafe-danger-zone-images")).toBe(false);
	});

	it("merges headers case-insensitively and supports null suppression", async () => {
		const requests: Array<Record<string, string>> = [];
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			requests.push(Object.fromEntries(new Headers(init?.headers)));
			return Response.json({ answers: wireAnswers });
		});
		const modelWithHeaders = {
			...model,
			headers: { authorization: "Bearer model", "X-Source": "model" },
		};

		await classify(modelWithHeaders, context, {
			apiKey: "secret",
			fetch,
			headers: { Authorization: "Bearer request", "x-source": "request" },
		});
		await classify(modelWithHeaders, context, {
			apiKey: "secret",
			fetch,
			headers: { Authorization: null },
		});

		expect(requests[0]).toMatchObject({ authorization: "Bearer request", "x-source": "request" });
		expect(Object.keys(requests[0]).filter((name) => name.toLowerCase() === "authorization")).toHaveLength(1);
		expect(requests[1]).not.toHaveProperty("authorization");
	});

	it("preserves prototype-sensitive question IDs in answers", async () => {
		const prototypeContext: ClassifierContext = {
			state: {},
			questions: JSON.parse(
				'{"__proto__":{"type":"bool","instructions":"Is this true?","criteria":{"true":"Yes","false":"No"}}}',
			),
		};
		const result = await classify(model, prototypeContext, {
			apiKey: "secret",
			fetch: async () => Response.json({ answers: JSON.parse('{"__proto__":{"type":"noul","noul":0.75}}') }),
		});

		const serializedAnswers = JSON.parse(JSON.stringify(result.answers)) as Record<string, unknown>;
		expect(result.stopReason).toBe("stop");
		expect(Object.keys(result.answers)).toEqual(["__proto__"]);
		expect(Object.hasOwn(result.answers, "__proto__")).toBe(true);
		expect(result.answers.__proto__).toEqual({ type: "bool", probability: 0.75 });
		expect(serializedAnswers.__proto__).toEqual({ type: "bool", probability: 0.75 });
	});

	it("reports request timeouts separately from caller cancellation", async () => {
		const result = await classify(model, context, {
			apiKey: "secret",
			timeoutMs: 5,
			maxRetries: 0,
			fetch: async (_input, init) => {
				const signal = init?.signal;
				if (!signal) throw new Error("missing request signal");
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			},
		});

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Request timed out after 5ms");
	});

	it("creates a fresh timeout for every retry attempt", async () => {
		const signals: AbortSignal[] = [];
		let attempt = 0;
		const result = await classify(model, context, {
			apiKey: "secret",
			timeoutMs: 1000,
			maxRetries: 1,
			fetch: async (_input, init) => {
				if (!(init?.signal instanceof AbortSignal)) throw new Error("missing request signal");
				signals.push(init.signal);
				attempt++;
				return attempt === 1
					? new Response("retry", { status: 500, headers: { "retry-after-ms": "0" } })
					: Response.json({ answers: wireAnswers });
			},
		});

		expect(result.stopReason).toBe("stop");
		expect(signals).toHaveLength(2);
		expect(signals[0]).not.toBe(signals[1]);
	});

	it("returns malformed responses as classifier errors", async () => {
		const result = await classify(model, context, {
			apiKey: "secret",
			fetch: async () => Response.json({ answers: {}, usage: { input_tokens: 10, output_tokens: 2 } }),
		});

		expect(result.stopReason).toBe("error");
		expect(result.answers).toEqual({});
		expect(result.errorMessage).toContain("did not return an answer for category");
		// The request was billed, so its usage is kept.
		expect(result.usage).toMatchObject({ input: 10, output: 2 });
	});

	it("ignores malformed usage", async () => {
		const result = await classify(model, context, {
			apiKey: "secret",
			fetch: async () => Response.json({ answers: wireAnswers, usage: { input_tokens: "many", output_tokens: 3 } }),
		});
		const withoutTokens = await classify(model, context, {
			apiKey: "secret",
			fetch: async () => Response.json({ answers: wireAnswers, usage: { cost: 0.1 } }),
		});

		expect(result.stopReason).toBe("stop");
		expect(result.usage).toMatchObject({ input: 0, output: 3, totalTokens: 3 });
		expect(withoutTokens.stopReason).toBe("stop");
		expect(withoutTokens.usage).toBeUndefined();
	});
});
