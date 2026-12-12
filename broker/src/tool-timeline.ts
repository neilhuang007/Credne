// Projects an opted-in, append-only tool timeline onto first-party OpenAI Responses history.
import { isDeepStrictEqual } from "node:util";
import type { Api, DeveloperMessage, Model, Tool } from "@oh-my-pi/pi-ai";
import {
	convertOpenAICodexResponsesTools,
	resolveCodexResponsesUrl,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { convertTools } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { responsesToolCallKind } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { findStrictToolSchemaViolation, isValidJsonSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { object, text, type WireObject } from "./wire.ts";

type ResponsesModel = Model<"openai-responses"> | Model<"openai-codex-responses">;
type ToolAddition = { at: number; tools: Tool[] };

type FallbackReason =
	| "unsupported-route"
	| "non-first-party-endpoint"
	| "connection-bound-history"
	| "tool-name-prefix"
	| "invalid-timeline-apis"
	| "api-not-opted-in"
	| "tool-choice"
	| "invalid-context"
	| "invalid-head-tools"
	| "invalid-additions"
	| "missing-addition-tool"
	| "unsupported-addition-tool"
	| "invalid-tool-schema"
	| "tool-call-result-group"
	| "invalid-tool-history"
	| "tool-used-before-addition"
	| "legacy-history-snapshot"
	| "existing-native-additions"
	| "custom-wire-name-conflict"
	| "invalid-anchor"
	| "incompatible-conversion"
	| "strict-mode-mismatch"
	| "projection-error";

type Fallback = { kind: "head-fallback"; reason: FallbackReason };

/** The broker's projection decision, never a claim that the provider accepted or cached it. */
export type ToolTimelineDiagnostic = { kind: "addition-applied" } | Fallback;

type Projection =
	| { diagnostic: { kind: "addition-applied" }; body: WireObject }
	| { diagnostic: Fallback; body?: never };

/** Builds a provider-specific pi-native body, or explains why the original tool head stays in charge. */
export function projectToolTimeline(body: WireObject, candidate: Model<Api>): Projection {
	const route = getResponsesModel(candidate);
	if (route.kind === "head-fallback") return { diagnostic: route };
	const { model } = route;
	const timeline = object(body.toolTimeline);
	const apis = timeline.apis;
	if (
		!Array.isArray(apis) ||
		!apis.every((api) => api === "openai-codex-responses" || api === "openai-responses") ||
		new Set(apis).size !== apis.length
	)
		return { diagnostic: fallback("invalid-timeline-apis") };
	if (!apis.includes(model.api)) return { diagnostic: fallback("api-not-opted-in") };
	if (object(body.options).toolChoice !== undefined) return { diagnostic: fallback("tool-choice") };
	const context = object(body.context);
	const { messages, tools, ...rest } = context;
	if (!Array.isArray(messages) || !Array.isArray(tools)) return { diagnostic: fallback("invalid-context") };
	const toolsByName = new Map<string, WireObject>();
	for (const rawTool of tools) {
		const tool = object(rawTool);
		const name = text(tool.name);
		if (!name || toolsByName.has(name)) return { diagnostic: fallback("invalid-head-tools") };
		toolsByName.set(name, tool);
	}
	const addedAt = new Map<string, number>();
	const read = readAdditions(timeline.additions, messages.length, toolsByName, addedAt);
	if (read.kind === "head-fallback") return { diagnostic: read };
	const { additions } = read;
	const historyFallback = insertionFallback(messages, additions, addedAt, model);
	if (historyFallback) return { diagnostic: historyFallback };
	for (const tool of toolsByName.values()) {
		const wireName = text(tool.customWireName);
		if (wireName && addedAt.has(wireName)) return { diagnostic: fallback("custom-wire-name-conflict") };
	}

	const projected = [];
	let previous = 0;
	try {
		for (const { at, tools: added } of additions) {
			const timestamp = object(messages[at - 1]).timestamp;
			if (typeof timestamp !== "number") return { diagnostic: fallback("invalid-anchor") };
			const converted = convertAdditions(model, added);
			if (converted.kind === "head-fallback") return { diagnostic: converted };
			for (; previous < at; previous++) projected.push(messages[previous]);
			projected.push({
				role: "developer",
				content: "",
				timestamp,
				providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
					{ type: "additional_tools", role: "developer", tools: converted.tools },
				]),
			} satisfies DeveloperMessage);
		}
		for (; previous < messages.length; previous++) projected.push(messages[previous]);
		const head = [...toolsByName].filter(([name]) => !addedAt.has(name)).map(([, tool]) => tool);
		return {
			diagnostic: { kind: "addition-applied" },
			body: {
				...body,
				context: { ...rest, messages: projected, ...(head.length > 0 && { tools: head }) },
			},
		};
	} catch {
		// Untrusted schemas or unsupported OMP conversion must leave the unmodified request in charge.
		return { diagnostic: fallback("projection-error") };
	}
}

function fallback(reason: FallbackReason): Fallback {
	return { kind: "head-fallback", reason };
}

function getResponsesModel(model: Model<Api>): { kind: "eligible"; model: ResponsesModel } | Fallback {
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses") {
		if (resolveCodexResponsesUrl(model.baseUrl) !== "https://chatgpt.com/backend-api/codex/responses")
			return fallback("non-first-party-endpoint");
		// The API discriminates Model's compatibility fields.
		return { kind: "eligible", model: model as Model<"openai-codex-responses"> };
	}
	if (model.provider === "openai" && model.api === "openai-responses") {
		const responses = model as Model<"openai-responses">; // The API discriminates Model's compatibility fields.
		if (model.baseUrl.replace(/\/+$/, "") !== "https://api.openai.com/v1")
			return fallback("non-first-party-endpoint");
		if (responses.compat.connectionBoundNativeHistory) return fallback("connection-bound-history");
		if (responses.compat.toolNamePrefix) return fallback("tool-name-prefix");
		return { kind: "eligible", model: responses };
	}
	return fallback("unsupported-route");
}

function readAdditions(
	value: unknown,
	length: number,
	toolsByName: ReadonlyMap<string, WireObject>,
	addedAt: Map<string, number>,
): { kind: "read"; additions: ToolAddition[] } | Fallback {
	if (!Array.isArray(value) || value.length === 0) return fallback("invalid-additions");
	const additions: ToolAddition[] = [];
	let previous = 0;
	for (const raw of value) {
		const { at, names } = object(raw);
		if (typeof at !== "number" || !Number.isInteger(at) || at <= previous || at > length)
			return fallback("invalid-additions");
		if (!Array.isArray(names) || names.length === 0) return fallback("invalid-additions");
		const tools: Tool[] = [];
		for (const name of names) {
			if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(name) || addedAt.has(name))
				return fallback("invalid-additions");
			const tool = toolsByName.get(name);
			if (!tool) return fallback("missing-addition-tool");
			if (!isValidJsonSchema(tool.parameters)) return fallback("invalid-tool-schema");
			if (
				typeof tool.description !== "string" ||
				(tool.strict !== undefined && typeof tool.strict !== "boolean") ||
				tool.native !== undefined ||
				tool.customFormat !== undefined ||
				tool.customWireName !== undefined ||
				tool.deferLoading !== undefined
			)
				return fallback("unsupported-addition-tool");
			// pi-native parameters are serialized JSON Schemas; the normal OMP converters accept this shape.
			tools.push(tool as unknown as Tool);
			addedAt.set(name, at);
		}
		additions.push({ at, tools });
		previous = at;
	}
	return { kind: "read", additions };
}

function insertionFallback(
	messages: readonly unknown[],
	additions: readonly ToolAddition[],
	addedAt: ReadonlyMap<string, number>,
	model: ResponsesModel,
): Fallback | undefined {
	const pending = new Set<string>();
	let next = 0;
	for (let index = 0; index <= messages.length; index++) {
		const message = object(messages[index]);
		if (additions[next]?.at === index) {
			// Changing the native input within a parallel call/result group can invalidate Responses pairing.
			if (pending.size || message.role === "toolResult") return fallback("tool-call-result-group");
			next++;
		}
		if (index === messages.length) break;
		if (message.role === "toolResult") {
			const name = text(message.toolName);
			const id = text(message.toolCallId);
			if (!name || !id) return fallback("invalid-tool-history");
			if ((addedAt.get(name) ?? 0) > index) return fallback("tool-used-before-addition");
			pending.delete(callId(id));
		} else if (message.role === "assistant") {
			if (!Array.isArray(message.content)) return fallback("invalid-tool-history");
			for (const rawBlock of message.content) {
				const block = object(rawBlock);
				if (block.type !== "toolCall") continue;
				const name = text(block.name);
				const id = text(block.id);
				if (!name || !id) return fallback("invalid-tool-history");
				if ((addedAt.get(name) ?? 0) > index) return fallback("tool-used-before-addition");
				pending.add(callId(id));
			}
		}
		const payload = object(message.providerPayload);
		if (payload.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) continue;
		if ((payload.provider ?? message.provider ?? model.provider) !== model.provider) continue;
		// A legacy full-history assistant snapshot replaces earlier items instead of appending them.
		if (message.role === "assistant" && payload.dt !== true && index >= additions[0].at)
			return fallback("legacy-history-snapshot");
		for (const rawItem of payload.items) {
			const item = object(rawItem);
			if (item.type === "additional_tools") return fallback("existing-native-additions");
			if (!responsesToolCallKind(item.type)) continue;
			const name = text(item.name);
			const id = text(item.call_id);
			if (!id) return fallback("invalid-tool-history");
			if (name && (addedAt.get(name) ?? 0) > index) return fallback("tool-used-before-addition");
			pending.add(id);
		}
	}
}

function callId(id: string): string {
	// OMP's transcript IDs may carry a native call ID and an item ID separated by a bar or newline.
	return id.split(/[|\n]/u, 1)[0];
}

function convertAdditions(model: ResponsesModel, tools: Tool[]) {
	const converted =
		model.api === "openai-codex-responses"
			? convertOpenAICodexResponsesTools(tools, model)
			: convertTools(tools, model.compat.supportsStrictMode !== false, model);
	if (
		converted.length !== tools.length ||
		!converted.every(
			(tool, index) =>
				tool.type === "function" &&
				tool.name === tools[index].name &&
				!findStrictToolSchemaViolation(tool.parameters),
		)
	)
		return fallback("incompatible-conversion");
	// Responses can learn to retry without strict mode inside OMP's session. Native history bypasses that step.
	if (
		model.api === "openai-responses" &&
		model.compat.supportsStrictMode !== false &&
		!isDeepStrictEqual(converted, convertTools(tools, false, model))
	)
		return fallback("strict-mode-mismatch");
	return { kind: "converted" as const, tools: converted };
}
