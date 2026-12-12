// Gives a subagent worker its own request layout: its agent prompt as the system prompt, and the
// parent conversation, when it has one, as the first block of its first message.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Provider } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { CONTEXT_FILES_MESSAGE_TYPE } from "../../core/context-files-message.ts";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { buildSystemPromptSections } from "../../core/system-prompt.ts";
import { upstreamIdentity } from "../accounts/catalog.ts";
import { OMP_NATIVE_API } from "../accounts/omp-native.ts";
import type { AccountProviderSpec } from "../accounts/provider.ts";
import { readWorkerConversation } from "./worker-conversation.ts";

/** Flag that marks a Pi process as a subagent worker. */
export const WORKER_FLAG = "subagent-worker";

/** Environment variable through which the runner passes the file holding the stripped parent conversation. */
export const WORKER_CONVERSATION_ENV = "PI_SUBAGENT_CONVERSATION";

/** Environment variable through which the runner passes the compaction focus of the worker's agent profile. */
export const WORKER_COMPACT_FOCUS_ENV = "PI_SUBAGENT_COMPACT_FOCUS";

const ompSystemSchema = Type.Object({ context: Type.Object({ systemPrompt: Type.Array(Type.String()) }) });
let inheritedConversation: { path: string; text: string } | undefined;

/**
 * Registers the worker flag and, in a worker, the request layout.
 *
 * The runner starts the worker with `--system-prompt <agent prompt file>` and `--tools <agent tools>`.
 * Here the sent system prompt is pinned to that agent prompt and the working directory, in that order.
 * Skills, appended prompt files and extension sections such as the MCP server list stay out, so every
 * worker of one agent type sends the same system prompt. The project instruction files are not in it:
 * the session sends them as a message before the task, as it does for the main agent.
 */
export function registerWorkerPrompt(pi: ExtensionAPI): void {
	pi.registerFlag(WORKER_FLAG, { description: "Internal isolated subagent worker", type: "boolean", default: false });
	let layout: { prompt: string; claudeBlocks: string[] } | undefined;
	pi.on("before_agent_start", (event) => {
		if (!pi.getFlag(WORKER_FLAG)) return;
		const { customPrompt, cwd } = event.systemPromptOptions;
		const workspace = buildSystemPromptSections({ customPrompt, cwd }).cwd;
		const prompt = [customPrompt, workspace].filter(Boolean).join("\n\n");
		layout = {
			prompt,
			claudeBlocks: [...(customPrompt ? [customPrompt] : []), `<project-context>\n${workspace}\n</project-context>`],
		};
		return { systemPrompt: prompt };
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!layout || ctx.model?.api !== OMP_NATIVE_API) return;
		const provider: (Provider & Pick<AccountProviderSpec, "upstream">) | undefined = ctx.modelRegistry.getProvider(
			ctx.model.provider,
		);
		if (upstreamIdentity(provider?.upstream, ctx.model.id)?.api !== "anthropic-messages") return;
		if (!Value.Check(ompSystemSchema, payload)) return;
		const { systemPrompt } = payload.context;
		if (systemPrompt.length !== 1 || systemPrompt[0] !== layout.prompt) return;
		return { ...payload, context: { ...payload.context, systemPrompt: layout.claudeBlocks } };
	});
	const conversationPath = process.env[WORKER_CONVERSATION_ENV];
	if (!conversationPath) return;
	// A runner-launched worker refuses to start RPC on a built-in extension load error. Check the
	// launch flag as well as the environment: a normal CLI spawned by a worker can inherit its env.
	let conversation =
		process.env.PI_SUBAGENT_WORKER_ID && process.argv.includes(`--${WORKER_FLAG}`)
			? loadInheritedConversation(conversationPath)
			: undefined;
	pi.on("context", (event) => {
		if (!pi.getFlag(WORKER_FLAG)) return;
		// Embedded callers can enable worker projection through the extension flag after registration.
		conversation ??= readWorkerConversation(conversationPath);
		return { messages: prependConversation(event.messages, conversation) };
	});
}

function loadInheritedConversation(path: string): string {
	// A worker's inherited snapshot is fixed even if its extension runtime is reloaded.
	if (inheritedConversation?.path === path) return inheritedConversation.text;
	try {
		const text = readWorkerConversation(path);
		inheritedConversation = { path, text };
		return text;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot read inherited worker conversation at ${path}: ${detail}`, { cause: error });
	}
}

/**
 * Puts the conversation before the content of the first message the model reads as the user's, as a
 * block of its own. That message is the session's context files when it sent them, else the task: the
 * worker cache looks for the conversation in the first block of the first user message. It is
 * added to each request instead of the transcript, so the task stays the recorded message and the
 * parent receives no copy of the conversation in the worker's results.
 */
function prependConversation(messages: AgentMessage[], conversation: string): AgentMessage[] {
	const index = messages.findIndex(
		(message) =>
			message.role === "user" || (message.role === "custom" && message.customType === CONTEXT_FILES_MESSAGE_TYPE),
	);
	const first = messages[index];
	if (first?.role !== "user" && first?.role !== "custom") return messages;
	const content = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content;
	const next = [...messages];
	next[index] = { ...first, content: [{ type: "text", text: conversation }, ...content] };
	return next;
}
