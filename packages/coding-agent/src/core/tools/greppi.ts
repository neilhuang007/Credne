// Greppi routes traces to Explorer and scores individual source lines with Jev.
import type { AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type ClassifierBoolQuestion,
	type ClassifierContext,
	type ClassifierResult,
	contentText,
	type Usage,
} from "@earendil-works/pi-ai";
import { selectJev } from "../classifier-selection.ts";
import type { ExtensionToolContext } from "../extensions/types.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	type GreppiCommand,
	greppiCommand,
	type ReadWindows,
	type SourceLine,
	surroundingLines,
} from "./greppi-command.ts";
import { rankedEvidence, renderExcerpts, type ScoredLine, shortlist } from "./greppi-rank.ts";
import { sliceHead, sliceTail } from "./truncate.ts";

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

type Goal = "question" | "request" | "command";
const relevant = 0.3;
const strong = 0.7;
const concurrentBatches = 4;

export class GreppiSearch {
	readonly request: GreppiCommand;
	usage?: Usage;
	private readonly worker: boolean;
	private readonly ctx?: ExtensionToolContext;
	private readonly signal?: AbortSignal;
	private readonly onResult?: (result: ClassifierResult) => void;
	private model?: ReturnType<typeof selectJev>;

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
		this.onResult = onResult;
	}

	/** Explorer receives the question and a runnable lookup, never parent history or another question prefix. */
	async explore(): Promise<AgentToolResult<undefined> | undefined> {
		const { question, lookup } = this.request;
		// Worker questions guide evidence selection only, even if a custom tool set exposes delegation.
		if (this.worker || !question || !this.ctx?.tools.some((tool) => tool.name === "subagent")) return;
		const result = await this.ask({
			state: { question: sliceHead(question, 2048), command: sliceHead(lookup ?? "", 2048) },
			questions: { trace },
		});
		const answer = result?.trace;
		if (answer?.type !== "bool" || !(answer.probability >= 0.7)) return;
		// The profile's explicit light tier skips the ordinary subagent tier classifier. The nested
		// runner records its own usage and permissions, so only the Jev receipt belongs here.
		const outcome = await this.ctx.executeTool(
			"subagent",
			{ agent: "explorer", task: `${question}\n\n${lookup}`, tier: "light", turn: 0 },
			{ signal: this.signal },
		);
		return { content: outcome.result.content, isError: outcome.isError, details: undefined, usage: this.usage };
	}

	/** Filtering changes only the text the caller sees. The command retains its output and status. */
	async excerpts(read: ReadWindows, path?: string): Promise<string | undefined> {
		const { source, lookup, question } = this.request;
		if (!source || !source.lines.length || !lookup) return;
		const { request, recent, title } = recentContext(
			this.ctx?.sessionManager.buildSessionProjection().messages ?? [],
		);
		const command = sliceHead(lookup, 2048);
		const task = question ? sliceHead(question, 2048) : request;
		// A pasted stack trace can outweigh the question. Rank files on the request line, then
		// use the details and any preceding user corrections to pick lines within those files.
		const matches = shortlist(source, task, question ? task : title);
		let partial = source.partial || matches.partial;
		const fallback = "Jev unavailable, showing lexical matches";
		if (!matches.lines.length) return;
		if (!(await this.selectModel())) return renderExcerpts(matches.lines, partial, fallback, path, source.diagnostic);
		let context: SourceLine[] = [];
		try {
			if (!source.diagnostic) context = await surroundingLines(matches.lines, read, this.deadline());
		} catch {
			// Timed out or the remote host lacks awk. The original grep matches are still evidence.
			this.signal?.throwIfAborted();
		}
		const goal = question ? "question" : request ? "request" : "command";
		const state = {
			...(request && { request }),
			...(recent && { recent }),
			...(question && { question: task }),
			command,
		};
		const batches = lineBatches(matches.lines, context);
		if (!batches.length) return renderExcerpts(matches.lines, partial, "only blank matches", path, source.diagnostic);
		const { evidence, unscored } = await this.scoreLines(batches, goal, state);
		const selected = rankedEvidence(evidence);
		const lexical = matches.lines.filter((line) => unscored.has(line));
		let notice = "no relevant evidence in the shortlist";
		if (unscored.size) {
			partial = true;
			notice = evidence.length || !lexical.length ? "Jev partial evidence, some lines unscored" : fallback;
		} else if (evidence.length) {
			notice = evidence.some(({ probability }) => probability >= strong) ? "Jev selection" : "Jev partial evidence";
		}
		return renderExcerpts(
			[...selected.lines, ...lexical],
			partial || selected.partial,
			notice,
			path,
			source.diagnostic,
		);
	}

	private async scoreLines(batches: SourceLine[][], goal: Goal, state: ClassifierContext["state"]) {
		// Bound latency even when a provider is unavailable. Preserve batch order for tied scores.
		const deadline = this.deadline();
		const pending = batches.entries();
		const results: ScoredLine[][] = [];
		const unscored = new Set<SourceLine>();
		const run = async () => {
			for (const [index, lines] of pending) {
				this.signal?.throwIfAborted();
				const answers = deadline.aborted ? undefined : await this.ask(lineRequest(lines, goal, state), deadline);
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
		await Promise.all(Array.from({ length: Math.min(batches.length, concurrentBatches) }, run));
		return { evidence: results.flat(), unscored };
	}

	private deadline() {
		const timeout = AbortSignal.timeout(3000);
		return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
	}

	private async selectModel() {
		if (!this.ctx) return;
		this.model ??= selectJev(this.ctx.modelRegistry, this.deadline());
		const model = await this.model;
		this.signal?.throwIfAborted();
		return model;
	}

	private async ask(context: ClassifierContext, signal = this.deadline()) {
		const model = await this.selectModel();
		if (!model || !this.ctx) return;
		const result = await this.ctx.modelRegistry.classify(model, context, { signal });
		// A later shell failure or cancellation cannot erase a completed provider call.
		if (this.onResult) this.onResult(result);
		else if (result.usage) this.usage = this.usage ? combineUsage(this.usage, result.usage) : result.usage;
		this.signal?.throwIfAborted();
		return result.stopReason === "stop" ? result.answers : undefined;
	}
}

// TypeSafe evaluates all questions against a shared state. Leave room for the conversation,
// line labels and the repeated criteria within both the request and individual question budgets.
const maxBatchBytes = 16_000;
const maxBatchLines = 192;

function lineBatches(matches: SourceLine[], context: SourceLine[]): SourceLine[][] {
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

function lineRequest(lines: SourceLine[], goal: Goal, state: ClassifierContext["state"]): ClassifierContext {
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

// Projection follows the caller's branch, compactions and context edits. Keep user corrections in
// order, separate from assistant text and tool output. Never copy thinking, images or tool metadata.
function recentContext(messages: AgentMessage[]): { request: string; recent: string; title: string } {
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
