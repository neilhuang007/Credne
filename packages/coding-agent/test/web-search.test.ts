// Covers the web_search tool: which subscription it asks the broker to search on, and what the model receives.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import type * as brokerClient from "../src/extensions/accounts/client.ts";
import type { BrokerAccount, BrokerModel } from "../src/extensions/accounts/client.ts";
import webSearchExtension from "../src/extensions/web-search/index.ts";

// No test reaches a real broker: the client is a fake and `fetchBroker` records the request it would send.
const broker = vi.hoisted(() => ({
	listAccounts: vi.fn(),
	accountModels: vi.fn(),
	connect: vi.fn(async () => ({ url: "http://127.0.0.1:1234", token: "broker-token", pid: 1 })),
	routeBaseUrl: (_connection: unknown, target: { key: string }) =>
		`http://127.0.0.1:1234/credne/v1/route/a.${target.key}`,
}));
const fetchBroker = vi.hoisted(() => vi.fn());
const appendEntry = vi.fn();
vi.mock("../src/extensions/accounts/index.ts", () => ({ createAccountBrokerClient: () => broker }));
vi.mock("../src/extensions/accounts/client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof brokerClient>()),
	fetchBroker,
}));

const found = {
	provider: "anthropic",
	model: "claude-haiku-4-5",
	answer: "Node 26 is the active LTS.",
	sources: [
		{ title: "Node.js releases", url: "https://nodejs.org/en/about/releases", publishedDate: "2 days ago" },
		{ title: "not a link", url: "javascript:alert(1)" },
	],
	notes: ["removed 1 source outside `-site:reddit.com`; the answer text is unfiltered and may draw on them"],
};

function account(id: string, provider: string, kind: BrokerAccount["kind"] = "oauth"): BrokerAccount {
	return {
		id,
		key: `key-${id}`,
		provider,
		kind,
		source: "test",
		status: "active",
		disabled: false,
		unavailable: false,
		quotaExceeded: false,
		modelCount: 0,
	};
}

const served = (...ids: string[]): BrokerModel[] => ids.map((id) => ({ id, thinking: true }));

function session(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "omp-native",
		provider,
		baseUrl: "http://127.0.0.1/credne-broker",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}

async function runSearch(
	active: Model<Api>,
	accounts: BrokerAccount[],
	models: Record<string, BrokerModel[]>,
	args: Record<string, unknown> = { query: "node lts" },
	{ transcript = [], toolCallId = "call" }: { transcript?: AgentMessage[]; toolCallId?: string } = {},
) {
	broker.listAccounts.mockResolvedValue(accounts);
	broker.accountModels.mockImplementation(async (key: string) => models[key] ?? []);
	// One branch, oldest first, each entry the child of the one before it, as the session stores it.
	const branch = transcript.map(
		(message, index): SessionEntry => ({
			type: "message",
			id: `entry-${index}`,
			parentId: index > 0 ? `entry-${index - 1}` : null,
			timestamp: new Date(0).toISOString(),
			message,
		}),
	);
	const ctx = {
		cwd: process.cwd(),
		model: active,
		sessionManager: {
			getSessionId: () => "session-1",
			getBranch: () => branch,
			getLeafEntry: () => branch.at(-1),
			getEntry: (id: string) => branch.find((entry) => entry.id === id),
		},
	} as unknown as ExtensionContext;
	const runtime = createExtensionRuntime();
	runtime.appendEntry = appendEntry;
	const extension = await loadExtensionFromFactory(
		webSearchExtension,
		process.cwd(),
		createEventBus(),
		runtime,
		"builtin:web-search",
	);
	const tool = extension.tools.get("web_search")!.definition;
	return tool.execute(toolCallId, args as never, undefined, undefined, ctx as never);
}

function assistant(...content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
	};
}

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });

const toolResult = (toolCallId: string): AgentMessage => ({
	role: "toolResult",
	toolCallId,
	toolName: "web_search",
	content: [{ type: "text", text: "A page about Node releases." }],
	isError: false,
	timestamp: 0,
});

const textPart = (value: string) => ({ type: "text" as const, text: value });

const thinkingPart = (value: string) => ({ type: "thinking" as const, thinking: value });

const searchCall = (id: string) => ({
	type: "toolCall" as const,
	id,
	name: "web_search",
	arguments: { query: "node lts" },
});

const resultText = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;

type BrokerCall = [url: string, options: { body: string; headers: Record<string, string> }];

const sent = () =>
	(fetchBroker.mock.calls as BrokerCall[]).map(([url, options]) => ({
		url,
		authorization: options.headers.authorization,
		body: JSON.parse(options.body) as { modelId: string; sessionId: string; query: string; context?: string },
	}));

beforeEach(() => {
	appendEntry.mockClear();
	fetchBroker.mockReset();
	fetchBroker.mockImplementation(async () => Response.json(found));
});

describe("web_search on a broker subscription", () => {
	it("asks the pool's subscription to search with the session model and session, never an API key", async () => {
		const result = await runSearch(
			session("pool:all", "claude-opus-5-5"),
			[account("key", "claude-api", "api-key"), account("plan", "claude")],
			{ "key-key": served("claude-opus-5-5"), "key-plan": served("claude-opus-5-5") },
		);
		expect(sent()).toEqual([
			{
				url: "http://127.0.0.1:1234/credne/v1/route/a.key-plan/search",
				authorization: "Bearer broker-token",
				body: { modelId: "claude-opus-5-5", sessionId: "session-1", query: "node lts" },
			},
		]);
		const text = resultText(result);
		expect(text).toContain("Node 26 is the active LTS.");
		expect(text).toContain("- [Node.js releases](https://nodejs.org/en/about/releases) (2 days ago)");
		expect(text).not.toContain("javascript:");
		expect(text).toContain("Notes:\n- removed 1 source outside `-site:reddit.com`");
	});

	it("persists reported search metrics without inferring a dollar charge", async () => {
		fetchBroker.mockImplementationOnce(async () =>
			Response.json({ ...found, usage: { inputTokens: 200, outputTokens: 34, searchRequests: 2 } }),
		);
		await runSearch(session("pool:all", "claude-sonnet"), [account("a", "claude")], {
			"key-a": served("claude-sonnet"),
		});
		expect(appendEntry).toHaveBeenCalledExactlyOnceWith("web-search-usage", {
			provider: "anthropic",
			model: "claude-haiku-4-5",
			input: 200,
			output: 34,
			searchRequests: 2,
		});
	});

	it("tries the next subscription after a usage limit and searches only on a pinned account", async () => {
		fetchBroker.mockImplementationOnce(async () =>
			Response.json({ error: { message: "account a: usage limit" } }, { status: 429 }),
		);
		const models = { "key-a": served("gpt-6-sol"), "key-b": served("gpt-6-sol") };
		await runSearch(session("pool:all", "gpt-6-sol"), [account("a", "codex"), account("b", "codex")], models);
		expect(sent().map((request) => request.url.split("/").at(-2))).toEqual(["a.key-a", "a.key-b"]);

		fetchBroker.mockClear();
		await runSearch(session("acct:b", "gpt-6-sol"), [account("a", "codex"), account("b", "codex")], models);
		expect(sent().map((request) => request.url.split("/").at(-2))).toEqual(["a.key-b"]);
	});

	it("reports a missing subscription and a broker refusal", async () => {
		await expect(
			runSearch(session("pool:all", "gpt-6-sol"), [account("key", "openai-api", "api-key")], {
				"key-key": served("gpt-6-sol"),
			}),
		).rejects.toThrow("No available Claude or ChatGPT subscription");
		fetchBroker.mockImplementation(async () =>
			Response.json({ error: { message: "gpt-6-sol has no hosted web search." } }, { status: 400 }),
		);
		await expect(
			runSearch(session("pool:codex", "gpt-6-sol"), [account("plan", "codex")], { "key-plan": served("gpt-6-sol") }),
		).rejects.toThrow("gpt-6-sol has no hosted web search.");
	});
});

describe("web_search on a session no subscription serves", () => {
	const limitOnce = () =>
		fetchBroker.mockImplementationOnce(async () =>
			Response.json({ error: { message: "usage limit" } }, { status: 429 }),
		);
	const searched = () => sent().map((request) => [request.url.split("/").at(-2), request.body.modelId]);
	// Claude is listed first, so the order comes from the rule rather than the listing.
	const accounts = [account("key", "claude-api", "api-key"), account("claude", "claude"), account("gpt", "codex")];
	const models = {
		"key-key": served("claude-opus-5-5"),
		"key-claude": served("claude-opus-5-5"),
		"key-gpt": served("gpt-6-sol"),
	};

	it("searches on ChatGPT first and falls to Claude when ChatGPT is rate limited", async () => {
		limitOnce();
		await runSearch(session("acct:key", "claude-opus-5-5"), accounts, models);
		expect(searched()).toEqual([
			["a.key-gpt", "gpt-6-sol"],
			["a.key-claude", "claude-opus-5-5"],
		]);
	});

	it("searches on Claude when it is the only subscription, also from a pool none of whose subscriptions serve the model", async () => {
		const claudeOnly = accounts.slice(0, 2);
		await runSearch(session("acct:key", "claude-opus-5-5"), claudeOnly, models);
		await runSearch(session("pool:all", "claude-api-only"), claudeOnly, models);
		expect(searched()).toEqual([
			["a.key-claude", "claude-opus-5-5"],
			["a.key-claude", "claude-opus-5-5"],
		]);
	});

	it("keeps a session pinned to a subscription on that subscription, even when it is rate limited", async () => {
		limitOnce();
		await expect(runSearch(session("acct:claude", "claude-opus-5-5"), accounts, models)).rejects.toThrow(
			"usage limit",
		);
		expect(searched()).toEqual([["a.key-claude", "claude-opus-5-5"]]);
	});
});

describe("web_search context from the agent's turn", () => {
	const search = (transcript: AgentMessage[], toolCallId?: string) =>
		runSearch(
			session("pool:all", "claude-opus-5-5"),
			[account("plan", "claude")],
			{ "key-plan": served("claude-opus-5-5") },
			{ query: "node lts" },
			{ transcript, toolCallId },
		);

	it("sends the text parts of the message that issued the call, without thinking or tool arguments", async () => {
		await search([
			user("Upgrade Node."),
			assistant(textPart("An earlier step."), searchCall("earlier")),
			toolResult("earlier"),
			assistant(
				thinkingPart("Private reasoning."),
				textPart("  Checking which Node release is LTS.  "),
				searchCall("call"),
				textPart("Then the upgrade notes."),
				searchCall("sibling"),
			),
			// A sequential batch stores a sibling's result before this call runs.
			toolResult("sibling"),
		]);
		expect(sent()[0]!.body).toEqual({
			modelId: "claude-opus-5-5",
			sessionId: "session-1",
			query: "node lts",
			context: "Checking which Node release is LTS.\n\nThen the upgrade notes.",
		});
	});

	it("falls back to the nearest earlier assistant text of the same turn", async () => {
		await search([
			user("Upgrade Node."),
			assistant(textPart("An older step."), searchCall("first")),
			toolResult("first"),
			assistant(textPart("Reading the release schedule first."), searchCall("second")),
			toolResult("second"),
			assistant(searchCall("third")),
			toolResult("third"),
			assistant(thinkingPart("Private reasoning."), searchCall("call")),
		]);
		expect(sent()[0]!.body.context).toBe("Reading the release schedule first.");
	});

	it("reads the message of the calling tool for a call another tool made", async () => {
		const script = { type: "toolCall" as const, id: "script", name: "codemode", arguments: { code: "search()" } };
		await search([user("Look it up."), assistant(textPart("Scripted lookups."), script)], "script/1");
		expect(sent()[0]!.body.context).toBe("Scripted lookups.");
	});

	it("leaves context out without assistant text in the turn, and never reads the user's message", async () => {
		// The turn's assistant messages have no text; only the earlier turn does.
		await search([
			assistant(textPart("The previous turn's answer.")),
			user("Search for the Node LTS."),
			assistant(searchCall("first")),
			toolResult("first"),
			assistant(thinkingPart("Only reasoning."), searchCall("call")),
		]);
		// A message that did not issue the call gives no context, and neither do messages before it.
		await search([user("Search."), assistant(textPart("Another call's message."), searchCall("other"))]);
		// An id that only starts with another call's id is not a call that call made.
		await search([user("Search."), assistant(textPart("A different call."), searchCall("cal"))]);
		expect(sent().map((request) => Object.hasOwn(request.body, "context"))).toEqual([false, false, false]);
	});
});

describe("web_search result text", () => {
	const closing = "This is a lightweight search, fetch the pages to fully read and understand the results yourself.";
	const search = async (result: Record<string, unknown>) => {
		fetchBroker.mockImplementation(async () => Response.json({ provider: "anthropic", notes: [], ...result }));
		return resultText(
			await runSearch(session("pool:all", "claude-opus-5-5"), [account("plan", "claude")], {
				"key-plan": served("claude-opus-5-5"),
			}),
		);
	};
	const evidence = [
		"https://nodejs.org/en/about/releases",
		'"Node.js 26 enters Active LTS"',
		"The release schedule; it names the current LTS line.",
	].join("\n");

	it("passes the evidence list whole and lists the sources it does not contain once each", async () => {
		const text = await search({
			answer: evidence,
			sources: [
				{ title: "Node.js releases", url: "https://nodejs.org/en/about/releases" },
				{ title: "Node 26 blog", url: "https://nodejs.org/en/blog/release/v26.0.0", publishedDate: "2026-10-28" },
				{ title: "Node 26 blog again", url: "https://nodejs.org/en/blog/release/v26.0.0" },
				{ title: "Endoflife", url: "https://endoflife.date/nodejs" },
			],
		});
		expect(text).toBe(
			[
				'Web search results for query: "node lts"',
				evidence,
				"Other results:\n- [Node 26 blog](https://nodejs.org/en/blog/release/v26.0.0) (2026-10-28)\n- [Endoflife](https://endoflife.date/nodejs)",
				closing,
			].join("\n\n"),
		);
	});

	it("leaves out Other results when the evidence list contains every source, and keeps notes before the closing line", async () => {
		const text = await search({
			answer: evidence,
			sources: [{ title: "Node.js releases", url: "https://nodejs.org/en/about/releases" }],
			notes: ["removed 1 source outside `site:nodejs.org`; the answer text is unfiltered and may draw on them"],
		});
		expect(text).toBe(
			[
				'Web search results for query: "node lts"',
				evidence,
				"Notes:\n- removed 1 source outside `site:nodejs.org`; the answer text is unfiltered and may draw on them",
				closing,
			].join("\n\n"),
		);
	});

	it("lists every source when the search returned no evidence list", async () => {
		const text = await search({
			sources: [
				{ title: "Node.js releases", url: "https://nodejs.org/en/about/releases", publishedDate: "2 days ago" },
				{ title: "Endoflife", url: "https://endoflife.date/nodejs" },
			],
		});
		expect(text).toBe(
			[
				'Web search results for query: "node lts"',
				"The search returned sources without a summary.",
				"Sources:\n1. [Node.js releases](https://nodejs.org/en/about/releases) (2 days ago)\n2. [Endoflife](https://endoflife.date/nodejs)",
				closing,
			].join("\n\n"),
		);
	});

	it("never cuts a long evidence list", async () => {
		const answer = `${"https://nodejs.org/en/about/releases\n".repeat(1_000)}end of list`;
		const text = await search({
			answer,
			sources: [{ title: "Node.js releases", url: "https://nodejs.org/en/about/releases" }],
		});
		expect(answer.length).toBeGreaterThan(16_000);
		expect(text).toContain(answer);
	});
});
