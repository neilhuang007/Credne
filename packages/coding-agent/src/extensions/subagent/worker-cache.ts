// Places a worker's provider cache entries where its siblings can read them.
import { createHash } from "node:crypto";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { isCacheWarmReplay } from "../../core/cache-warmer.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { OMP_NATIVE_API } from "../accounts/omp-native.ts";
import { brokerPromptCacheKind } from "../accounts/provider.ts";
import { PARENT_CONVERSATION_TAG } from "./parent-conversation.ts";
import type { RequestParent } from "./worker-channel.ts";

interface CacheIdentity {
	key: string;
	sharedKey: string;
}

/**
 * When siblings can read a prefix the leader sent. Anthropic serves a cache entry once its response begins; OpenAI
 * serves a prefix only to requests sent after the request that wrote it completed.
 */
type PrefixReadiness = "response-start" | "response-end";

interface CachePrefix {
	identity: CacheIdentity;
	readiness: PrefixReadiness;
}

/**
 * Marks reusable prefixes and admits siblings once the leader's prefix is readable: at the start of an Anthropic
 * response, after an OpenAI response completed.
 */
export function registerWorkerCache(pi: ExtensionAPI, requestParent?: RequestParent): void {
	if (!process.env.PI_SUBAGENT_WORKER_ID) return;
	let instructions: string | undefined;
	pi.on("before_agent_start", ({ systemPromptOptions: { customPrompt } }) => {
		const protocol = customPrompt?.match(/^(?:[\s\S]*?\n)?# Agent Teammate Communication\r?\n[\s\S]*?(?=\n#{1,6} )/);
		instructions = protocol?.[0].trimEnd() ?? customPrompt;
	});
	let admitted: CacheIdentity | undefined;
	let pending: (CachePrefix & { startedAt: number }) | undefined;
	const resetPrefix = () => {
		admitted = undefined;
		pending = undefined;
	};
	pi.on("model_select", resetPrefix);
	pi.on("thinking_level_select", resetPrefix);
	pi.on("before_provider_request", async (event, ctx) => {
		// Provider payloads are a wire boundary: each adapter owns its request shape.
		const next = preparePayload(event.payload, ctx, instructions, admitted);
		if (isCacheWarmReplay()) return next?.payload;
		if (!next) {
			resetPrefix();
			return;
		}
		if (!admitted) await requestParent?.({ type: "cache_wait", ...next.identity }, undefined);
		pending =
			!admitted || admitted.sharedKey === next.identity.sharedKey
				? { identity: next.identity, readiness: next.readiness, startedAt: Date.now() }
				: undefined;
		return next.payload;
	});
	pi.on("provider_stream_event", async (event, ctx) => {
		if (!pending || isCacheWarmReplay() || event.provider !== ctx.model?.provider || event.model !== ctx.model.id)
			return;
		if (!isPrefixReadable(event.api, pending.readiness, event.data)) return;
		const { identity, startedAt } = pending;
		pending = undefined;
		admitted ??= identity;
		await requestParent?.({ type: "cache_ready", key: admitted.key, startedAt }, undefined);
	});
}

const blockSchema = Type.Object({
	type: Type.String(),
	text: Type.Optional(Type.String()),
	cache_control: Type.Optional(Type.Unknown()),
});

const messageSchema = Type.Object({
	role: Type.Optional(Type.String()),
	content: Type.Optional(Type.Union([Type.String(), Type.Array(blockSchema)])),
});

const prefixFields = {
	model: Type.Optional(Type.String()),
	tools: Type.Optional(Type.Array(Type.Unknown())),
	thinking: Type.Optional(Type.Unknown()),
	output_config: Type.Optional(Type.Unknown()),
	reasoning: Type.Optional(Type.Unknown()),
	tool_choice: Type.Optional(Type.Unknown()),
	betas: Type.Optional(Type.Array(Type.String())),
	cache_control: Type.Optional(Type.Unknown()),
};

const anthropicPayloadSchema = Type.Object({
	...prefixFields,
	system: Type.Array(blockSchema),
	tools: Type.Optional(Type.Array(Type.Object({ cache_control: Type.Optional(Type.Unknown()) }))),
	messages: Type.Array(messageSchema),
});

const ompPayloadSchema = Type.Object({
	modelId: Type.String(),
	context: Type.Object({
		systemPrompt: Type.Optional(Type.Array(Type.String())),
		tools: Type.Optional(Type.Array(Type.Unknown())),
		inactiveTools: Type.Optional(Type.Array(Type.Unknown())),
		messages: Type.Array(messageSchema),
	}),
	options: Type.Object({
		sessionId: Type.String(),
		cacheRetention: Type.Optional(Type.String()),
		reasoning: Type.Optional(Type.String()),
		toolChoice: Type.Optional(Type.Unknown()),
	}),
});
const responsesPayloadSchema = Type.Object({
	...prefixFields,
	prompt_cache_key: Type.String(),
	instructions: Type.Optional(Type.String()),
	input: Type.Array(messageSchema),
});
const chatPayloadSchema = Type.Object({
	...prefixFields,
	prompt_cache_key: Type.String(),
	messages: Type.Array(messageSchema),
});

type AnthropicPayload = Static<typeof anthropicPayloadSchema>;
type PrefixFields = Static<typeof responsesPayloadSchema>;
type WireMessage = Static<typeof messageSchema>;

function preparePayload(
	payload: unknown,
	ctx: ExtensionContext,
	instructions: string | undefined,
	admitted: CacheIdentity | undefined,
): (CachePrefix & { payload: unknown }) | undefined {
	if (ctx.model?.api === OMP_NATIVE_API) {
		if (!Value.Check(ompPayloadSchema, payload) || payload.options.cacheRetention === "none") return undefined;
		const kind = brokerPromptCacheKind(ctx.modelRegistry.getProvider(ctx.model.provider), payload.modelId);
		if (kind === undefined) return undefined;
		const { context, options } = payload;
		if (kind === "anthropic" && options.cacheRetention === undefined && process.env.PI_CACHE_RETENTION === "none")
			return undefined;
		const system = context.systemPrompt;
		const prefix = identifyPrefix(
			{
				model: payload.modelId,
				tools: kind === "anthropic" ? [context.tools, context.inactiveTools] : context.tools,
				reasoning: options.reasoning,
				tool_choice: options.toolChoice,
			},
			system,
			context.messages,
			ctx,
			kind === "anthropic" ? brokerClaudeHead(system) : openAIHead(system, context.messages, instructions),
			admitted,
		);
		if (kind === "anthropic") {
			// OMP marks its request head, not the block before the task. Don't gate a reference it cannot warm.
			return {
				identity: { key: prefix.sharedKey, sharedKey: prefix.sharedKey },
				readiness: "response-start",
				payload: {
					...payload,
					cacheAffinity: "anthropic-shared-prefix",
					cacheAffinityKey: routingKey(admitted ?? prefix),
				},
			};
		}
		return {
			identity: prefix,
			readiness: "response-end",
			payload: {
				...payload,
				cacheAffinity: "shared-prefix",
				options: { ...options, promptCacheKey: routingKey(admitted ?? prefix) },
			},
		};
	}
	if (Value.Check(anthropicPayloadSchema, payload)) {
		const marked = markConversationEnd(payload, instructions);
		if (!marked) return undefined;
		return {
			payload: marked.payload,
			identity: identifyPrefix(payload, payload.system, payload.messages, ctx, marked.head, admitted),
			readiness: "response-start",
		};
	}
	if (Value.Check(responsesPayloadSchema, payload)) {
		const prefix = identifyPrefix(
			payload,
			payload.instructions,
			payload.input,
			ctx,
			openAIHead(payload.instructions, payload.input, instructions),
			admitted,
		);
		return {
			identity: prefix,
			readiness: "response-end",
			payload: { ...payload, prompt_cache_key: routingKey(admitted ?? prefix) },
		};
	}
	if (Value.Check(chatPayloadSchema, payload)) {
		const prefix = identifyPrefix(
			payload,
			undefined,
			payload.messages,
			ctx,
			openAIHead(undefined, payload.messages, instructions),
			admitted,
		);
		return {
			identity: prefix,
			readiness: "response-end",
			payload: { ...payload, prompt_cache_key: routingKey(admitted ?? prefix) },
		};
	}
	return undefined;
}

function routingKey(identity: CacheIdentity): string {
	return `subagent-${identity.sharedKey.slice(0, 48)}`;
}

interface SharedHead {
	system: unknown;
	preamble?: WireMessage[];
}

function brokerClaudeHead(system?: string[]): SharedHead | undefined {
	if (!system) return undefined;
	const suffix = system.findIndex((block) => block.startsWith("<project-context>") || block.startsWith("<memories>"));
	return suffix > 0 ? { system: system.slice(0, suffix) } : undefined;
}

function openAIHead(
	system: string | string[] | undefined,
	messages: WireMessage[],
	instructions?: string,
): SharedHead | undefined {
	if (!instructions) return undefined;
	if (typeof system === "string" && system.startsWith(instructions)) return { system: instructions };
	if (Array.isArray(system) && system[0]?.startsWith(instructions)) return { system: [instructions] };
	const first = messages[0];
	if (
		(first?.role === "developer" || first?.role === "system") &&
		typeof first.content === "string" &&
		first.content.startsWith(instructions)
	) {
		return { system, preamble: [{ ...first, content: instructions }] };
	}
	return undefined;
}

function identifyPrefix(
	payload: Omit<PrefixFields, "input" | "prompt_cache_key">,
	system: unknown,
	messages: WireMessage[],
	ctx: ExtensionContext,
	head: SharedHead | undefined,
	admitted: CacheIdentity | undefined,
): CacheIdentity {
	const firstUser = messages.findIndex((message) => message.role === "user");
	const content = messages[firstUser]?.content;
	const conversation = typeof content === "string" ? undefined : content?.[0]?.text;
	const preamble = messages.slice(0, Math.max(0, firstUser));
	const sharedKey = createHash("sha256")
		.update(
			JSON.stringify([
				head ? undefined : ctx.cwd,
				ctx.model?.provider,
				ctx.model?.api,
				ctx.model?.baseUrl,
				ctx.model?.id,
				payload.model,
				ctx.thinkingLevel,
				payload.tools,
				head ? head.system : system,
				head?.preamble ?? preamble,
				payload.thinking,
				payload.output_config,
				payload.reasoning,
				payload.tool_choice,
				payload.betas,
			]),
		)
		.digest("hex");
	if (admitted?.sharedKey === sharedKey) return admitted;
	const key = createHash("sha256")
		.update(
			JSON.stringify([
				sharedKey,
				head ? [system, preamble] : undefined,
				conversation?.startsWith(PARENT_CONVERSATION_TAG) ? conversation : undefined,
			]),
		)
		.digest("hex");
	return { key, sharedKey };
}

/** Preserves the full system, reference and tail; spend spare slots on the common instructions and tools. */
function markConversationEnd(
	payload: AnthropicPayload,
	instructions?: string,
): { payload: AnthropicPayload; head?: SharedHead } | undefined {
	const last = payload.system.at(-1);
	if (!last || last.cache_control === undefined) return undefined;
	const marker = last.cache_control;
	const firstUser = payload.messages.findIndex((message) => message.role === "user");
	const firstContent = payload.messages[firstUser]?.content;
	const reference =
		typeof firstContent !== "string" && firstContent?.[0]?.text?.startsWith(PARENT_CONVERSATION_TAG)
			? firstContent[0]
			: undefined;
	const tail = payload.messages
		.flatMap((message) => (typeof message.content === "string" ? [] : (message.content ?? [])))
		.findLast((block) => block.cache_control !== undefined);
	let used =
		1 +
		Number(reference !== undefined) +
		Number(tail !== undefined && tail !== reference) +
		Number(payload.cache_control !== undefined);
	const system = payload.system.slice(0, -1).map(withoutMarker);
	let head: SharedHead | undefined;
	if (used < 4 && instructions && last.text?.startsWith(instructions) && last.text.length > instructions.length) {
		system.push({ ...last, text: instructions });
		head = { system: [...system] };
		system.push({ ...last, text: last.text.slice(instructions.length) });
		used++;
	} else {
		system.push(last);
	}
	const toolBudget = head && payload.betas?.some((beta) => beta.startsWith("message-threads-")) ? 3 : 4;
	const toolCheckpoint =
		used < toolBudget ? payload.tools?.findLast((tool) => tool.cache_control !== undefined) : undefined;
	const tools = payload.tools?.map((tool) => (tool === toolCheckpoint ? tool : withoutMarker(tool)));
	const messages = payload.messages.map((message) => {
		if (typeof message.content === "string" || !message.content) return message;
		return {
			...message,
			content: message.content.map((block) => {
				if (block === reference) return { ...block, cache_control: marker };
				return block === tail ? block : withoutMarker(block);
			}),
		};
	});
	return { payload: { ...payload, system, ...(tools ? { tools } : {}), messages }, head };
}

function withoutMarker<T extends { cache_control?: unknown }>(block: T): Omit<T, "cache_control"> {
	const { cache_control: _marker, ...rest } = block;
	return rest;
}

const providerEventSchema = Type.Object({ type: Type.String() });
const completedEventSchema = Type.Object({ response: Type.Object({ status: Type.String() }) });
const completionsEventSchema = Type.Object({
	choices: Type.Array(Type.Object({ finish_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])) })),
});
const ompOutputEvents = new Set(["text_delta", "thinking_delta", "toolcall_delta", "done"]);
// Codex can end with response.done, which pi-ai renames to response.completed only after this hook has seen it.
const responseEndEvents = new Set(["response.completed", "response.incomplete", "response.done"]);

function isPrefixReadable(api: string, readiness: PrefixReadiness, data: unknown): boolean {
	// Raw provider events are a wire boundary.
	if (readiness === "response-start") {
		// OMP's start frame can precede prefill; Anthropic sends message_start after it.
		if (!Value.Check(providerEventSchema, data)) return false;
		return api === OMP_NATIVE_API ? ompOutputEvents.has(data.type) : data.type === "message_start";
	}
	// Error events and broken streams never match: a failed leader frees its siblings when its run ends or at the cap.
	if (api === "openai-completions") {
		return Value.Check(completionsEventSchema, data) && data.choices.some((choice) => !!choice.finish_reason);
	}
	if (!Value.Check(providerEventSchema, data)) return false;
	if (api === OMP_NATIVE_API) return data.type === "done";
	return (
		responseEndEvents.has(data.type) &&
		Value.Check(completedEventSchema, data) &&
		(data.response.status === "completed" || data.response.status === "incomplete")
	);
}
