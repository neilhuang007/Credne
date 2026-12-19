// Asks a classifier model whether each context file is related to the task of a run, so that files with nothing to
// say about the task can be left out of the context.
//
// The owner decided that the question is asked after the run's first turn that used tools, not when the prompt
// arrives: a prompt such as "do it" names no task by itself, and what the model does first does. The classifier is
// therefore shown the prompt and that turn's text and tool calls.
//
// The question, its criteria and the threshold are all in this file. Their form follows TypeSafe's guidance for
// its Jev model (https://docs.typesafe.ai/concepts/how-to-build-with-system-one.md, primitives/noul.md and its
// agent skill): one yes/no judgment, the state as named fields that the question points at by backticked path,
// yes meaning the file is related, each side of the criteria described as a situation, a separate request per
// file so no file sways the answer about another, and a failed call never read as a no. The question up to
// "`request`" is the owner's; the clause after it, which points at the first turn, and the criteria were drafted
// for it. All of it is meant to be reviewed and edited by a person.
import type { AssistantMessage, ClassifierBoolQuestion, ClassifierResult, Usage } from "@earendil-works/pi-ai";
import { type ClassifierModels, selectClassifier } from "./classifier-selection.ts";
import type { ContextFile } from "./context-files-message.ts";

/** What the classifier answered about one file. A failed call is not an answer. */
export type FileRelevance =
	| { path: string; outcome: "judged"; probability: number; usage?: Usage }
	| { path: string; outcome: "failed"; reason: "timeout" | "error" | "malformed"; message?: string; usage?: Usage };

/** The answers of one classifier model about a set of files. */
export interface ContextFilesJudgement {
	/** `provider/id` of the classifier model. */
	classifier: string;
	latencyMs: number;
	files: FileRelevance[];
}

/** Session entry type under which every judgement is recorded, with the mode it ran in and the paths left out. */
export const CONTEXT_FILES_RELEVANCE_ENTRY = "core:context-files-relevance";

/**
 * Whether the classifier can be asked about a run that `prompt` starts: the prompt has text and a classifier model
 * is available. Never throws and waits at most three seconds.
 */
export async function canJudgeContextFiles(prompt: string, models: ClassifierModels): Promise<boolean> {
	// A run started without text, such as by an image alone, names no task. TypeSafe notes that the model reads an
	// empty field as a signal, so it would answer no and the file would be left out.
	if (prompt.trim() === "") return false;
	return (await selectClassifier(models, AbortSignal.timeout(timeoutMs), "context")) !== undefined;
}

/**
 * Asks the preferred classifier model, once per file, whether the file is related to the task that `prompt` gave
 * and that the model started on in `firstTurn`. Undefined, with nothing asked, when {@link canJudgeContextFiles}
 * is false. Never throws and waits at most three seconds.
 */
export async function judgeContextFiles(
	prompt: string,
	firstTurn: AssistantMessage,
	files: ContextFile[],
	models: ClassifierModels,
	onResult?: (result: ClassifierResult) => void,
): Promise<ContextFilesJudgement | undefined> {
	if (prompt.trim() === "") return undefined;
	const startedAt = Date.now();
	const signal = AbortSignal.timeout(timeoutMs);
	const classifier = await selectClassifier(models, signal, "context");
	if (!classifier) return undefined;
	const task = {
		request: clip(prompt, maxRequestChars),
		first_steps: clip(firstSteps(firstTurn), maxFirstStepsChars),
	};
	const answers = await Promise.all(
		files.map(async (file): Promise<FileRelevance> => {
			const result = await models.classify(
				classifier,
				{
					state: { ...task, instruction_file: clip(file.content, maxFileChars) },
					questions: { related: relatedQuestion },
				},
				{ signal },
			);
			onResult?.(result);
			return { path: file.path, ...readAnswer(result, signal), ...(result.usage && { usage: result.usage }) };
		}),
	);
	return { classifier: `${classifier.provider}/${classifier.id}`, latencyMs: Date.now() - startedAt, files: answers };
}

/** The paths of the files the classifier is confident are unrelated. An unsettled or failed answer is not one. */
export function unrelatedPaths(judgement: ContextFilesJudgement): string[] {
	return judgement.files.flatMap((file) =>
		file.outcome === "judged" && file.probability < maxUnrelatedProbability ? [file.path] : [],
	);
}

// The classifier's answer waits at most this long; past it every file is sent.
const timeoutMs = 3_000;

const relatedQuestion: ClassifierBoolQuestion = {
	type: "bool",
	instructions:
		"Is the information in `instruction_file` related to completing the task in `request`, which the agent has started on as `first_steps` shows?",
	criteria: {
		true: "The file holds a rule, command or fact that the work on this task would follow or use. A general working rule, such as how to write code, test, commit or answer, counts for any task that involves that kind of work.",
		false: "The task needs none of what the file says: the request is about an unrelated topic, or about work the file does not cover.",
	},
};

// Jev reads 32,000 tokens per question. These caps keep a request within that; a longer file is judged by its start.
const maxRequestChars = 16_000;
const maxFirstStepsChars = 8_000;
const maxFileChars = 60_000;
const maxMessageChars = 200;

// TypeSafe's starting thresholds for a yes/no answer are 0.7 for yes and 0.3 for no, with the band between meaning
// the question is not settled. Leaving a file out is the costly mistake, so only a settled no does it.
const maxUnrelatedProbability = 0.3;

/** The text and the tool calls of a turn, one per line. Its reasoning is left out: it can be encrypted or redacted. */
function firstSteps(turn: AssistantMessage): string {
	return turn.content
		.flatMap((block) => {
			if (block.type === "text") return [block.text];
			if (block.type === "toolCall") return [`${block.name} ${JSON.stringify(block.arguments)}`];
			return [];
		})
		.join("\n");
}

function readAnswer(
	result: ClassifierResult,
	signal: AbortSignal,
):
	| { outcome: "judged"; probability: number }
	| { outcome: "failed"; reason: "timeout" | "error" | "malformed"; message?: string } {
	if (result.stopReason !== "stop") {
		const message = result.errorMessage && clip(result.errorMessage, maxMessageChars);
		return { outcome: "failed", reason: signal.aborted ? "timeout" : "error", ...(message && { message }) };
	}
	const answer = result.answers.related;
	// The answer is a provider's wire response, so its shape is checked before it decides what the model is sent.
	if (answer?.type !== "bool" || !Number.isFinite(answer.probability))
		return { outcome: "failed", reason: "malformed" };
	return { outcome: "judged", probability: answer.probability };
}

/** The first `max` characters, with a split surrogate pair replaced rather than sent as invalid text. */
function clip(text: string, max: number): string {
	return text.slice(0, max).toWellFormed();
}
