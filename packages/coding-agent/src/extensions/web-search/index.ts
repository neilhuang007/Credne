// The `web_search` tool: hosted search on a Claude or ChatGPT subscription, sent by the broker through oh-my-pi.
import { type Api, type AssistantMessage, type Model, RATE_LIMIT_RETRY_MIN_MS } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { WEB_SEARCH_USAGE_ENTRY } from "../../core/session-usage.ts";
import { sleep } from "../../utils/sleep.ts";
import { ALL_POOL, accountProviderId, familyOf, POOL_PROVIDER_PREFIX } from "../accounts/catalog.ts";
import { type BrokerAccount, type BrokerClient, type BrokerModel, fetchBroker } from "../accounts/client.ts";
import { createAccountBrokerClient } from "../accounts/index.ts";
import { matchesServingAccount, observeServingAccount, type ServingAccount } from "../serving-account.ts";

/** One source of a search result. */
export interface SearchSource {
	title: string;
	url: string;
	publishedDate?: string;
}

/** A finished search as the broker reports it. */
export interface SearchResult {
	provider: string;
	model?: string;
	answer?: string;
	sources: SearchSource[];
	/** What oh-my-pi's query post-filter changed, such as sources removed outside a domain filter. */
	notes: string[];
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		totalTokens?: number;
		searchRequests?: number;
	};
}

/**
 * Registers `web_search`. The broker runs the search with oh-my-pi's own web search providers on a Claude or ChatGPT
 * subscription, so the request is the one oh-my-pi sends apart from its prompt, which asks for a list of evidence; API
 * keys are never used for it.
 */
export default function webSearchExtension(pi: ExtensionAPI): void {
	const client = createAccountBrokerClient();
	const servingAccount = observeServingAccount(pi);
	pi.registerTool({
		name: "web_search",
		label: "Web search",
		description: describeWebSearch(new Date()),
		parameters: Type.Object({
			query: Type.String({ description: "The search query to use" }),
		}),
		async execute(toolCallId, { query }, signal, _onUpdate, ctx) {
			const trimmed = query.trim();
			if (trimmed.length < 2 || trimmed.length > 4096) {
				throw new Error("Enter a search query between 2 and 4096 characters.");
			}
			const timeout = AbortSignal.timeout(120_000);
			const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const sessionId = ctx.sessionManager.getSessionId();
			const context = searchContext(ctx.sessionManager, toolCallId);
			let limited: Error | undefined;
			for await (const { account, modelId } of eligibleSubscriptions(
				client,
				ctx.model,
				servingAccount(ctx),
				deadline,
			)) {
				// Only wait when another subscription can actually retry the search.
				if (limited) await sleep(RATE_LIMIT_RETRY_MIN_MS, deadline);
				const answer = await searchAccount(
					client,
					account.key,
					{ modelId, sessionId, query: trimmed, ...(context && { context }) },
					deadline,
				);
				if (answer.type === "limited") {
					limited = new Error(answer.message);
					continue;
				}
				// The broker reports tokens and request counts, not a dollar amount. Record the
				// receipt separately so calls nested under another tool are counted as well.
				if (ctx.sessionManager.getSessionId() === sessionId) {
					const { provider, model, usage } = answer.result;
					pi.appendEntry(WEB_SEARCH_USAGE_ENTRY, {
						provider,
						model,
						input: usage?.inputTokens,
						output: usage?.outputTokens,
						totalTokens: usage?.totalTokens,
						searchRequests: usage?.searchRequests,
					});
				}
				return {
					content: [{ type: "text" as const, text: formatResults(trimmed, answer.result) }],
					details: { account: account.id, query: trimmed, ...answer.result },
				};
			}
			throw (
				limited ??
				new Error(
					"No available Claude or ChatGPT subscription for this search. Use /accounts add claude-subscription or /accounts add codex, then select an available subscription model with /model.",
				)
			);
		},
	});
}

/**
 * The search's context: the text the agent wrote in the assistant message that issued this call or, when that message
 * has none, in the nearest earlier assistant message of the same turn. The walk stops at the user's message, which is
 * never read, nor are thinking, tool arguments or tool results.
 */
function searchContext(sessionManager: ReadonlySessionManager, toolCallId: string): string | undefined {
	// The calling message is stored before its tools run; the leaf may be a later result of the same batch.
	let issued = false;
	for (
		let entry = sessionManager.getLeafEntry();
		entry;
		entry = entry.parentId ? sessionManager.getEntry(entry.parentId) : undefined
	) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") return undefined;
		if (message.role !== "assistant") continue;
		issued ||= issuedCall(message, toolCallId);
		const text = issued ? messageText(message) : "";
		if (text) return text;
	}
	return undefined;
}

/** Whether the message made this call, directly or through a tool whose calls get the id `<parent id>/<n>`. */
function issuedCall(message: AssistantMessage, toolCallId: string): boolean {
	return message.content.some(
		(block) => block.type === "toolCall" && (block.id === toolCallId || toolCallId.startsWith(`${block.id}/`)),
	);
}

function messageText(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" && block.text.trim() ? [block.text.trim()] : []))
		.join("\n\n");
}

// The owner's first line, then the current-month line of Claude Code's concise WebSearch description.
function describeWebSearch(now: Date): string {
	const month = now.toLocaleString("en-US", { month: "long", year: "numeric" });
	return `Searches the web using a specialized query.

- The current month is ${month} — use this when searching for recent information.`;
}

const closingLine = "This is a lightweight search, fetch the pages to fully read and understand the results yourself.";

/**
 * The tool result text: the search agent's evidence list whole, then the sources it did not cite, then any notes and
 * the reminder to read the pages. Without an evidence list every source is listed instead.
 */
function formatResults(query: string, result: SearchResult): string {
	const answer = result.answer?.trim();
	const sections = [`Web search results for query: "${query}"`];
	if (answer) {
		const others = uncitedSources(result.sources, answer).map((source) => `- ${sourceLink(source)}`);
		sections.push(answer, ...(others.length > 0 ? [`Other results:\n${others.join("\n")}`] : []));
	} else {
		const sources = result.sources.map((source, index) => `${index + 1}. ${sourceLink(source)}`);
		sections.push("The search returned sources without a summary.", `Sources:\n${sources.join("\n")}`);
	}
	if (result.notes.length > 0) sections.push(`Notes:\n${result.notes.map((note) => `- ${note}`).join("\n")}`);
	if (result.sources.length > 0) sections.push(closingLine);
	return sections.join("\n\n");
}

/** The sources whose URL the answer text does not contain, one per URL. */
function uncitedSources(sources: SearchSource[], answer: string): SearchSource[] {
	const seen = new Set<string>();
	return sources.filter((source) => {
		if (seen.has(source.url) || answer.includes(source.url)) return false;
		seen.add(source.url);
		return true;
	});
}

function sourceLink(source: SearchSource): string {
	return `[${source.title}](${source.url})${source.publishedDate ? ` (${source.publishedDate})` : ""}`;
}

/**
 * The subscriptions to search on, best first, with the session model each one serves. A session served by a
 * subscription keeps to it: pinned to one, it searches only there; on a pool, it searches the pool's subscriptions that
 * offer the session's model. Any other session (pinned to another account, on a pool without such a subscription, or
 * outside the broker) searches every available subscription, ChatGPT before Claude, with the session's model when the
 * subscription offers it and its first model otherwise. The broker then picks oh-my-pi's search model for it (Claude
 * Haiku on Claude, GPT-6 Luna on ChatGPT).
 */
async function* eligibleSubscriptions(
	client: BrokerClient,
	active: Model<Api> | undefined,
	serving: ServingAccount | undefined,
	signal: AbortSignal,
): AsyncGenerator<{ account: BrokerAccount; modelId: string }> {
	const provider = active?.provider ?? "";
	const pool = provider.startsWith(POOL_PROVIDER_PREFIX) ? provider.slice(POOL_PROVIDER_PREFIX.length) : undefined;
	const subscriptions = (await client.listAccounts(signal)).filter(
		(account) => account.kind === "oauth" && (account.provider === "claude" || account.provider === "codex"),
	);
	const pinned = subscriptions.find((account) => accountProviderId(account.id) === provider);
	const available = subscriptions.filter(
		(account) =>
			!account.disabled &&
			!account.unavailable &&
			!account.quotaExceeded &&
			!(account.retryAfter && Date.parse(account.retryAfter) > Date.now()),
	);
	const sessionModel = (models: BrokerModel[]) => models.find((model) => model.id === active?.id);
	if (pinned || pool) {
		const accounts = available.filter(
			(account) =>
				(!pinned || account === pinned) && (!pool || pool === ALL_POOL || pool === familyOf(account.provider)),
		);
		if (serving) {
			accounts.sort(
				(left, right) =>
					Number(matchesServingAccount(right, serving)) - Number(matchesServingAccount(left, serving)),
			);
		}
		let served = false;
		for await (const offer of offeredModels(client, accounts, sessionModel, signal)) {
			served = true;
			yield offer;
		}
		if (pinned || served) return;
	}
	const chatgptFirst = available.toSorted(
		(left, right) => Number(right.provider === "codex") - Number(left.provider === "codex"),
	);
	yield* offeredModels(client, chatgptFirst, (models) => sessionModel(models) ?? models[0], signal);
}

/** Each account in order with the model `choose` picks from the ones it offers; accounts without one are skipped. */
async function* offeredModels(
	client: BrokerClient,
	accounts: BrokerAccount[],
	choose: (models: BrokerModel[]) => BrokerModel | undefined,
	signal: AbortSignal,
): AsyncGenerator<{ account: BrokerAccount; modelId: string }> {
	for (const account of accounts) {
		signal.throwIfAborted();
		const offered = choose(await client.accountModels(account.key, signal));
		if (offered) yield { account, modelId: offered.id };
	}
}

/** Asks the broker to search on one pinned account. A usage limit lets the next subscription try. */
async function searchAccount(
	client: BrokerClient,
	key: string,
	request: { modelId: string; sessionId: string; query: string; context?: string },
	signal: AbortSignal,
): Promise<{ type: "found"; result: SearchResult } | { type: "limited"; message: string }> {
	const connection = await client.connect(signal);
	const response = await fetchBroker(`${client.routeBaseUrl(connection, { type: "account", key })}/search`, {
		method: "POST",
		headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
		body: JSON.stringify(request),
		signal,
	});
	const payload: unknown = await response.json().catch(() => undefined);
	if (!response.ok) {
		const message = brokerError(payload) ?? `Hosted web search failed (HTTP ${response.status}).`;
		if (response.status === 429) return { type: "limited", message };
		throw new Error(message);
	}
	return { type: "found", result: parseResult(payload) };
}

// Broker responses are wire input: read only checked fields.
function field(value: unknown, key: string): unknown {
	return value !== null && typeof value === "object" && Object.hasOwn(value, key)
		? (value as Record<string, unknown>)[key]
		: undefined;
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function brokerError(payload: unknown): string | undefined {
	return optionalText(field(field(payload, "error"), "message"));
}

function optionalCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseResult(payload: unknown): SearchResult {
	const rawSources = field(payload, "sources");
	const rawNotes = field(payload, "notes");
	const rawUsage = field(payload, "usage");
	const inputTokens = optionalCount(field(rawUsage, "inputTokens"));
	const outputTokens = optionalCount(field(rawUsage, "outputTokens"));
	const totalTokens = optionalCount(field(rawUsage, "totalTokens"));
	const searchRequests = optionalCount(field(rawUsage, "searchRequests"));
	const sources = (Array.isArray(rawSources) ? rawSources : []).flatMap((source): SearchSource[] => {
		const url = optionalText(field(source, "url"));
		const parsed = url ? URL.parse(url) : null;
		if (!url || !parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return [];
		const title =
			optionalText(field(source, "title"))
				?.replace(/[\s\p{Cc}]+/gu, " ")
				.trim() || parsed.hostname;
		const publishedDate = optionalText(field(source, "publishedDate"));
		return [{ title: title.slice(0, 200), url, ...(publishedDate && { publishedDate }) }];
	});
	return {
		provider: optionalText(field(payload, "provider")) ?? "unknown",
		model: optionalText(field(payload, "model")),
		answer: optionalText(field(payload, "answer")),
		sources,
		...(inputTokens !== undefined ||
		outputTokens !== undefined ||
		totalTokens !== undefined ||
		searchRequests !== undefined
			? { usage: { inputTokens, outputTokens, totalTokens, searchRequests } }
			: {}),
		notes: (Array.isArray(rawNotes) ? rawNotes : [])
			.flatMap((note) => (typeof note === "string" && note ? [note.slice(0, 500)] : []))
			.slice(0, 10),
	};
}
