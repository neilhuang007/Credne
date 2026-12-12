import type { DeveloperMessage } from "@oh-my-pi/pi-ai";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { array, object, type WireObject } from "./wire.ts";

export const OPENAI_RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses";
export const CHATGPT_RESPONSES_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";

type EncryptedItem = {
	type: "reasoning";
	encrypted_content: string;
	summary: { type: "summary_text"; text: string }[];
};

/** Add opaque reasoning to the API adapter's native input without adopting the source turn's identity or response IDs. */
export function projectChatgptReasoning(body: WireObject, modelId: string): WireObject | undefined {
	const context = object(body.context);
	const messages = array(context.messages);
	let projected: unknown[] | undefined;
	for (const [index, rawMessage] of messages.entries()) {
		const message = object(rawMessage);
		if (
			message.credneReasoningSource === "chatgpt" &&
			message.role === "assistant" &&
			message.provider === "openai-codex" &&
			message.api === "openai-codex-responses" &&
			message.model === modelId &&
			(message.upstreamModel === undefined || message.upstreamModel === modelId) &&
			(message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length") &&
			typeof message.timestamp === "number"
		) {
			const content = array(message.content).map(object);
			const items = leadingReasoning(message, content);
			if (items.length) {
				projected ??= messages.slice(0, index);
				projected.push({
					role: "developer",
					content: "",
					timestamp: message.timestamp,
					providerPayload: createOpenAIResponsesHistoryPayload("openai", items),
				} satisfies DeveloperMessage);
				if (
					!content.some(
						(block) => block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim(),
					)
				) {
					const summary = items.flatMap((item) => item.summary.map((part) => part.text)).join("\n\n");
					if (summary) {
						projected.push({ ...message, content: [{ type: "thinking", thinking: summary }, ...content] });
						continue;
					}
				}
			}
		}
		projected?.push(rawMessage);
	}
	return projected && { ...body, context: { ...context, messages: projected } };
}

function leadingReasoning(message: WireObject, content: WireObject[]): EncryptedItem[] {
	if (
		!content.some(
			(block) =>
				block.type === "toolCall" ||
				(block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0),
		)
	)
		return [];
	const items: EncryptedItem[] = [];
	const payload = object(message.providerPayload);
	if (payload.type === "openaiResponsesHistory" && payload.provider === "openai-codex" && payload.dt === true) {
		for (const rawItem of array(payload.items)) {
			const item = object(rawItem);
			if (item.type !== "reasoning") break;
			appendEncrypted(items, item);
		}
	}
	if (items.length) return items;
	for (const block of content) {
		if (block.type !== "thinking") break;
		if (typeof block.thinkingSignature !== "string") continue;
		try {
			appendEncrypted(items, object(JSON.parse(block.thinkingSignature)));
		} catch {}
	}
	return items;
}

function appendEncrypted(items: EncryptedItem[], item: WireObject): void {
	if (item.type !== "reasoning" || typeof item.encrypted_content !== "string" || !item.encrypted_content) return;
	const summary = array(item.summary).flatMap<EncryptedItem["summary"][number]>((entry) => {
		const part = object(entry);
		return part.type === "summary_text" && typeof part.text === "string"
			? [{ type: "summary_text", text: part.text }]
			: [];
	});
	items.push({ type: "reasoning", encrypted_content: item.encrypted_content, summary });
}
