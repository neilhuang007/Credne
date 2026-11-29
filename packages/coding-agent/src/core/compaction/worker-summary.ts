// Writes the summary a subagent worker continues from after compaction: one chat request with Claude Code's
// continuation-summary prompt, over the previous summary and the messages the compaction replaces, which follows the
// focus of the worker's agent profile when it has one.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import { convertToLlm, createCompactionSummaryMessage } from "../messages.ts";
import { tryModel, withInstructions } from "./block-condenser.ts";
import { truncatedMarker } from "./transcript-cleaner.ts";
import { serializeConversation } from "./utils.ts";

// Claude Code's context compaction summary prompt for its SDK, chosen by the user. "above" is "below", since the
// conversation follows in the user message; the line that lists the user messages comes from Claude Code's
// conversation summarization prompt, since for a worker those messages are its whole brief; and the line that asks
// for summary tags is left out. It is meant to be reviewed and edited by a person, not reworded by an agent.
const workerSummaryPrompt = `You have been working on the task described below but have not yet completed it. Write a continuation summary that will allow you (or another instance of yourself) to resume work efficiently in a future context window where the conversation history will be replaced with this summary. Your summary should be structured, concise, and actionable. Include:
1. Task Overview
The user's core request and success criteria
Any clarifications or constraints they specified
List ALL user messages that are not tool results.
2. Current State
What has been completed so far
Files created, modified, or analyzed (with paths if relevant)
Key outputs or artifacts produced
3. Important Discoveries
Technical constraints or requirements uncovered
Decisions made and their rationale
Errors encountered and how they were resolved
What approaches were tried that didn't work (and why)
4. Next Steps
Specific actions needed to complete the task
Any blockers or open questions to resolve
Priority order if multiple steps remain
5. Context to Preserve
User preferences or style requirements
Domain-specific details that aren't obvious
Any promises made to the user
Be concise but complete—err on the side of including information that would prevent duplicate work or repeated mistakes. Write in a way that enables immediate resumption of the task.`;

// The heading under which Claude Code appends the instructions a compaction was given.
function focusInstructions(focus: string): string {
	return `Additional Instructions:\n${focus}`;
}

const paragraphBreak = "\n\n";

/**
 * Writes the summary from the previous compaction's summary, if any, and the messages this compaction replaces, in at
 * most `maxChars` characters of conversation, following the `focus` of the worker's agent profile when it has one. The
 * previous summary opens the conversation as it opened the worker's context; of that message only the summary text is
 * rendered. Rejects with the reason when the request gets no usable reply after its retry, and with the abort reason
 * once `signal` aborts.
 */
export async function writeWorkerSummary(
	previousSummary: string | undefined,
	messages: readonly AgentMessage[],
	focus: string | undefined,
	maxChars: number,
	complete: (context: Context, signal: AbortSignal | undefined) => Promise<AssistantMessage>,
	signal: AbortSignal | undefined,
): Promise<string> {
	const opening =
		previousSummary === undefined
			? []
			: [createCompactionSummaryMessage(previousSummary, 0, new Date().toISOString())];
	const reply = await tryModel(
		withInstructions(workerSummaryPrompt, focus, focusInstructions),
		fitConversation(convertToLlm([...opening, ...messages]), maxChars),
		complete,
		signal,
	);
	if (!reply.ok) throw new Error(`The worker summary got no usable reply: ${reply.reason}`);
	return reply.text;
}

/**
 * The messages serialized for the summary request. When the text exceeds `maxChars`: the first message, which holds
 * the task or the previous summary, then the marker line and as many of the final messages as fit the rest, each whole.
 */
function fitConversation(messages: Message[], maxChars: number): string {
	const parts = messages.map((message) => serializeConversation([message])).filter((part) => part !== "");
	const whole = parts.join(paragraphBreak);
	if (whole.length <= maxChars) return whole;
	const [first, ...rest] = parts;
	let start = rest.length;
	let chars = first.length + paragraphBreak.length + truncatedMarker.length;
	while (start > 0 && chars + paragraphBreak.length + rest[start - 1].length <= maxChars) {
		start--;
		chars += paragraphBreak.length + rest[start].length;
	}
	return [first, truncatedMarker, ...rest.slice(start)].join(paragraphBreak);
}
