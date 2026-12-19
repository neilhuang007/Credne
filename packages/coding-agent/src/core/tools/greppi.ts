// Greppi routes traces to Explorer and scores individual source lines.
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type ClassifierBoolQuestion,
	type ClassifierContext,
	type ClassifierResult,
	contentText,
	type Usage,
} from "@earendil-works/pi-ai";
import { classifierMode, GEMINI_DECISION_ID, selectClassifier } from "../classifier-selection.ts";
import type { ExtensionToolContext } from "../extensions/types.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	type GreppiCommand,
	greppiCommand,
	type ReadWindows,
	type SourceLine,
	surroundingLines,
} from "./greppi-command.ts";
import { type GreppiShortlist, rankedEvidence, renderExcerpts, type ScoredLine, shortlist } from "./greppi-rank.ts";
import { sliceHead, sliceTail, truncateTail } from "./truncate.ts";

// Claude Code tool-description-grep.md (2.1.235) and system-prompt-subagent-delegation-cost-guidance.md
// (2.1.296) distinguish a known lookup from a search requiring multiple rounds.
const trace: ClassifierBoolQuestion = {
	type: "bool",
	instructions:
		"Does answering `question` require multiple rounds of search beyond `command` and its surrounding code?",
	criteria: {
		true: "The search must follow related code across several files or directories to reach a conclusion.",
		false: "A direct lookup can locate the requested file, declaration, value or behavior in the matches or nearby code.",
	},
};

// Claude Code system-prompt-agent-thread-notes.md (2.1.301) and agent-prompt-read-only-search-agent.md
// (2.1.173) call for relevant locations and excerpts that support the answer.
const lineCriteria = {
	true: "The line locates the requested code or provides evidence needed to understand the answer.",
	false: "The line only shares search terms or adds no useful evidence for this task.",
};

const filter: ClassifierBoolQuestion = {
	type: "bool",
	instructions:
		"Would a sample of matches from each greppi call in `command` suffice for its intended use, given `previousTurn`?",
	criteria: {
		true: "All searches are for inspection. It is fine if some matches are left out.",
		false: "At least one search requires exact results. The agent or a downstream command relies on the matching lines as data.",
	},
};

/** The task each candidate line is scored against: the explicit question, the user's request or the command. */
export type GreppiGoal = "question" | "request" | "command";
const relevant = 0.3;
const strong = 0.7;
const jevBatches = { name: "Jev", lines: 32, concurrency: 16 };
const geminiBatches = { name: "Gemini", lines: 192, concurrency: 4 };

export const greppiExplorerCall = new AsyncLocalStorage<true>();

/** The lines Greppi shows from a shortlist, whether some were left out, and how they were chosen. */
export interface GreppiSelection {
	lines: SourceLine[];
	partial: boolean;
	notice: string;
	local?: boolean;
}

export class GreppiSearch {
	readonly request: GreppiCommand;
	private readonly worker: boolean;
	private readonly ctx?: ExtensionToolContext;
	private readonly signal?: AbortSignal;
	private readonly classifier: GreppiClassifier;

	constructor(
		command: string,
		worker: boolean,
		ctx?: ExtensionToolContext,
		signal?: AbortSignal,
		onResult?: (result: ClassifierResult) => void,
	) {
		this.request = greppiCommand(command);
		this.worker = worker;
		this.ctx = ctx;
		this.signal = signal;
		this.classifier = new GreppiClassifier(ctx, signal, onResult);
	}

	/** Classifier usage of this search when no receipt callback records each call. */
	get usage(): Usage | undefined {
		return this.classifier.usage;
	}

	status(output: "original" | "excerpts" | "explorer"): string | undefined {
		if (!this.request.invoked) return;
		const steps = [...this.classifier.steps];
		if (output === "original") steps.push("returned original grep");
		if (output === "explorer") steps.push("sent to Explorer");
		return steps.join(" · ");
	}

	async prepare(command: string, toolCallId: string): Promise<void> {
		const { script, source, lookup } = this.request;
		if (!script && !source) return;
		const previousTurn = previousAgentTurn(
			this.ctx?.sessionManager.buildSessionProjection().messages ?? [],
			toolCallId,
		);
		if (!script && !previousTurn) {
			if (source?.verbatim) this.request.source = undefined;
			return;
		}
		const result = await this.classifier
			.ask("filter", {
				state: { ...(previousTurn && { previousTurn }), command },
				questions: { filter },
			})
			.catch(() => undefined);
		this.signal?.throwIfAborted();
		const answer = result?.filter;
		if (answer?.type === "bool" && answer.probability >= 0.8 && answer.probability <= 1) {
			if (script) this.request.command = script.command;
		} else if (script) {
			this.request.script = undefined;
		} else if (lookup) {
			this.request.command = lookup.replace(/^greppi /, "command grep ");
			this.request.source = undefined;
			this.request.question = undefined;
		}
	}

	/** Explorer receives the question and a runnable lookup, never parent history or another question prefix. */
	async explore(): Promise<AgentToolResult<undefined> | undefined> {
		const { question, lookup } = this.request;
		const ctx = this.ctx;
		// Worker questions guide evidence selection only, even if a custom tool set exposes delegation.
		if (this.worker || !question || !ctx?.tools.some((tool) => tool.name === "subagent")) return;
		const result = await this.classifier.ask("routing", {
			state: { question: sliceHead(question, 2048), command: sliceHead(lookup ?? "", 2048) },
			questions: { trace },
		});
		const answer = result?.trace;
		if (answer?.type !== "bool" || !(answer.probability >= 0.7)) return;
		// The profile's explicit light tier skips the ordinary subagent tier classifier. The nested
		// runner records its own usage and permissions, so only the classifier receipt belongs here.
		const outcome = await greppiExplorerCall.run(true, () =>
			ctx.executeTool(
				"subagent",
				{ agent: "explorer", task: `${question}\n\n${lookup}`, tier: "light", turn: 0 },
				{ signal: this.signal },
			),
		);
		return { content: outcome.result.content, isError: outcome.isError, details: undefined, usage: this.usage };
	}

	/** Filtering changes only the text the caller sees. The command retains its output and status. */
	async excerpts(read: ReadWindows, path?: string): Promise<string | undefined> {
		const { script, source } = this.request;
		if (!script?.output.length && !source?.lines.length) return;
		const context = recentContext(this.ctx?.sessionManager.buildSessionProjection().messages ?? []);
		if (!script) return this.selectExcerpts(this.request, context, read, path);
		let text = "";
		let selected = false;
		for (const part of script.output) {
			if (typeof part === "string") {
				text += part;
				continue;
			}
			if (part.source?.diagnostic) return;
			if (!part.source?.lines.length) continue;
			const excerpts = await this.selectExcerpts(part, context, read, path);
			if (!excerpts) return;
			text += `${excerpts}\n`;
			selected = true;
		}
		return selected ? truncateTail(text).content : undefined;
	}

	private async selectExcerpts(
		search: GreppiCommand,
		{ request, recent, title }: ReturnType<typeof recentContext>,
		read: ReadWindows,
		path?: string,
	): Promise<string | undefined> {
		const { source, lookup, question } = search;
		if (!source || !lookup || (source.verbatim && source.diagnostic)) return;
		const command = sliceHead(lookup, 2048);
		const task = question ? sliceHead(question, 2048) : request;
		// A pasted stack trace can outweigh the question. Rank files on the request line, then
		// use the details and any preceding user corrections to pick lines within those files.
		const matches = shortlist(source, task, question ? task : title);
		if (!matches.lines.length) return;
		const goal = question ? "question" : request ? "request" : "command";
		const state = {
			...(request && { request }),
			...(recent && { recent }),
			...(question && { question: task }),
			command,
		};
		const surrounding =
			source.diagnostic || source.stdin || source.verbatim
				? undefined
				: (signal: AbortSignal) => surroundingLines(matches.lines, read, signal, source.directory);
		const selection = await this.classifier.select(
			{ lines: matches.lines, partial: source.partial || matches.partial },
			goal,
			state,
			surrounding,
		);
		if (selection.local) this.classifier.steps.add("local ranking");
		return renderExcerpts(selection.lines, selection.partial, selection.notice, path, source.diagnostic);
	}
}

/**
 * Line selection, shared by Greppi and `web_fetch`: one classifier per search, a three second deadline per
 * step, and one usage total when no receipt callback records each call.
 */
export class GreppiClassifier {
	readonly steps = new Set<string>();
	usage?: Usage;
	private readonly ctx?: ExtensionToolContext;
	private readonly signal?: AbortSignal;
	private readonly onResult?: (result: ClassifierResult) => void;
	private model?: ReturnType<typeof selectClassifier>;

	constructor(ctx?: ExtensionToolContext, signal?: AbortSignal, onResult?: (result: ClassifierResult) => void) {
		this.ctx = ctx;
		this.signal = signal;
		this.onResult = onResult;
	}

	/**
	 * Score the shortlist and the lines `surrounding` reads around it against `goal`, then keep the best evidence.
	 * Without a classifier the shortlist stands in its lexical order.
	 */
	async select(
		matches: GreppiShortlist,
		goal: GreppiGoal,
		state: ClassifierContext["state"],
		surrounding?: (signal: AbortSignal) => Promise<SourceLine[]>,
	): Promise<GreppiSelection> {
		const model = await this.selectModel();
		const gemini = model
			? model.id === GEMINI_DECISION_ID
			: classifierMode(this.ctx?.modelRegistry.classifierMode) === "gemini";
		const limits = gemini ? geminiBatches : jevBatches;
		const fallbackNotice = `${limits.name} unavailable, showing lexical matches`;
		if (!model) return { ...matches, local: true, notice: fallbackNotice };
		let context: SourceLine[] = [];
		try {
			if (surrounding) context = await surrounding(this.deadline());
		} catch {
			// Timed out or the remote host lacks awk. The original matches are still evidence.
			this.signal?.throwIfAborted();
		}
		const batches = lineBatches(matches.lines, context, limits.lines);
		if (!batches.length) return { ...matches, local: true, notice: "only blank matches" };
		const { evidence, unscored } = await this.scoreLines(batches, goal, state, limits.concurrency);
		const selected = rankedEvidence(evidence);
		const lexical = matches.lines.filter((line) => unscored.has(line));
		const local = !evidence.length && lexical.length > 0;
		const failed = unscored.size > 0 && unscored.size === batches.reduce((count, batch) => count + batch.length, 0);
		this.steps.add(`${limits.name} ranking${failed ? " failed" : unscored.size ? " incomplete" : ""}`);
		let notice = "no relevant evidence in the shortlist";
		if (unscored.size) {
			notice = local ? fallbackNotice : `${limits.name} partial evidence, some lines unscored`;
		} else if (evidence.length) {
			notice = evidence.some(({ probability }) => probability >= strong)
				? `${limits.name} selection`
				: `${limits.name} partial evidence`;
		}
		return {
			lines: [...selected.lines, ...lexical],
			partial: matches.partial || selected.partial || unscored.size > 0,
			notice,
			local,
		};
	}

	/** Undefined without a classifier or when the call did not finish. */
	async ask(stage: "filter" | "routing" | "ranking", context: ClassifierContext, signal = this.deadline()) {
		if (!this.ctx) return;
		const model =
			stage === "routing"
				? await selectClassifier(this.ctx.modelRegistry, signal, "explorer")
				: await this.selectModel();
		this.signal?.throwIfAborted();
		if (!model) return;
		const result = await this.ctx.modelRegistry.classify(model, context, { signal });
		if (stage !== "ranking") {
			const name = model.id === GEMINI_DECISION_ID ? "Gemini" : "Jev";
			this.steps.add(`${name} ${stage}${result.stopReason === "stop" ? "" : " failed"}`);
		}
		// A later shell failure or cancellation cannot erase a completed provider call.
		if (this.onResult) this.onResult(result);
		else if (result.usage) this.usage = this.usage ? combineUsage(this.usage, result.usage) : result.usage;
		this.signal?.throwIfAborted();
		return result.stopReason === "stop" ? result.answers : undefined;
	}

	private async scoreLines(
		batches: SourceLine[][],
		goal: GreppiGoal,
		state: ClassifierContext["state"],
		concurrency: number,
	) {
		// Bound latency even when a provider is unavailable. Preserve batch order for tied scores.
		const deadline = this.deadline();
		const pending = batches.entries();
		const results: ScoredLine[][] = [];
		const unscored = new Set<SourceLine>();
		const run = async () => {
			for (const [index, lines] of pending) {
				this.signal?.throwIfAborted();
				const answers = deadline.aborted
					? undefined
					: await this.ask("ranking", lineRequest(lines, goal, state), deadline);
				const scored: ScoredLine[] = [];
				for (const [i, line] of lines.entries()) {
					const answer = answers?.[lineId(i)];
					if (answer?.type !== "bool" || !(answer.probability >= 0 && answer.probability <= 1)) {
						unscored.add(line);
					} else if (answer.probability >= relevant) {
						scored.push({ line, probability: answer.probability });
					}
				}
				results[index] = scored;
			}
		};
		await Promise.all(Array.from({ length: Math.min(batches.length, concurrency) }, run));
		return { evidence: results.flat(), unscored };
	}

	private deadline() {
		const timeout = AbortSignal.timeout(3000);
		return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
	}

	private async selectModel() {
		if (!this.ctx) return;
		this.model ??= selectClassifier(this.ctx.modelRegistry, this.deadline(), "greppi");
		const model = await this.model;
		this.signal?.throwIfAborted();
		return model;
	}
}

// TypeSafe evaluates all questions against a shared state. Leave room for the conversation,
// line labels and the repeated criteria within both the request and individual question budgets.
const maxBatchBytes = 16_000;

function lineBatches(matches: SourceLine[], context: SourceLine[], maxBatchLines: number): SourceLine[][] {
	const files = Map.groupBy(
		[...matches, ...context].filter((line) => line.text.trim()),
		(line) => line.path,
	);
	const batches: SourceLine[][] = [];
	let batch: SourceLine[] = [];
	let bytes = 0;
	for (const [path, lines] of files) {
		lines.sort((a, b) => a.number - b.number);
		const pathBytes = Buffer.byteLength(path);
		const sizes = lines.map((line) => Buffer.byteLength(line.text) + 32);
		// Keep a file together if it would fit in an empty batch.
		if (
			batch.length + lines.length > maxBatchLines ||
			bytes + pathBytes + sizes.reduce((sum, size) => sum + size, 0) > maxBatchBytes
		) {
			if (batch.length) batches.push(batch);
			batch = [];
			bytes = 0;
		}
		bytes += pathBytes;
		for (const [i, line] of lines.entries()) {
			if (batch.length && (batch.length === maxBatchLines || bytes + sizes[i] > maxBatchBytes)) {
				batches.push(batch);
				batch = [];
				bytes = pathBytes;
			}
			batch.push(line);
			bytes += sizes[i];
		}
	}
	if (batch.length) batches.push(batch);
	return batches;
}

function lineId(index: number) {
	return `L${String(index).padStart(3, "0")}`;
}

function lineRequest(lines: SourceLine[], goal: GreppiGoal, state: ClassifierContext["state"]): ClassifierContext {
	const questions: ClassifierContext["questions"] = {};
	const document: Record<string, { path: string; lines: string }> = {};
	let index = 0;
	let file = 0;
	for (const [path, group] of Map.groupBy(lines, (line) => line.path)) {
		const key = `F${file++}`;
		const rows = group.map((line) => {
			const id = lineId(index++);
			questions[id] = {
				type: "bool",
				instructions: `Does line \`${id}\` in \`document.${key}\` help with the task in \`${goal}\`?`,
				criteria: lineCriteria,
			};
			return `${id}| ${line.match ? "match " : ""}${line.number}:${line.text}`;
		});
		document[key] = { path, lines: rows.join("\n") };
	}
	return { state: { ...state, document }, questions };
}

function previousAgentTurn(messages: AgentMessage[], toolCallId: string): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "user") break;
		if (message.role !== "assistant") continue;
		if (
			message.content.some(
				(block) => block.type === "toolCall" && (block.id === toolCallId || toolCallId.startsWith(`${block.id}/`)),
			)
		)
			continue;
		if (message.stopReason === "error" || message.stopReason === "aborted") break;
		const transcript: string[] = [];
		for (const block of message.content) {
			if (block.type === "text" && block.text.trim()) transcript.push(`assistant: ${block.text}`);
			if (block.type === "toolCall" && block.name === "bash" && typeof block.arguments.command === "string") {
				transcript.push(`bash: ${block.arguments.command}`);
			}
		}
		return transcript.join("\n");
	}
	return "";
}

/** The conversation the classifier reads beside the candidate lines: recent user requests, recent visible text, the request's first line. */
// Projection follows the caller's branch, compactions and context edits. Keep user corrections in
// order, separate from assistant text and tool output. Never copy thinking, images or tool metadata.
export function recentContext(messages: AgentMessage[]): { request: string; recent: string; title: string } {
	const requests: string[] = [];
	const history: string[] = [];
	let remaining = 3072;
	let lines = 500;
	for (let i = messages.length - 1; i >= 0 && requests.length < 4; i--) {
		const message = messages[i];
		if (message.role === "user") {
			const value = contentText(message.content);
			// The title often names the symbol, while a follow up or correction comes at the end.
			requests.unshift(value.length <= 1024 ? value : `${sliceHead(value, 509)}\n...\n${sliceTail(value, 510)}`);
		} else if (remaining > 0 && lines > 0 && (message.role === "assistant" || message.role === "toolResult")) {
			if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted"))
				continue;
			const value = contentText(message.content);
			if (!value) continue;
			const suffix = sliceTail(value, remaining).split("\n").slice(-lines);
			const item = `${message.role}: ${suffix.join("\n")}`;
			history.unshift(item);
			remaining -= item.length + 1;
			lines -= suffix.length;
		}
	}
	return {
		request: requests.join("\n"),
		recent: history.join("\n"),
		title: requests.at(-1)?.trim().split("\n", 1)[0] ?? "",
	};
}
