// Covers the question a classifier model is asked about each context file, and how its answers are read.
import { join } from "node:path";
import {
	type ClassifierAnswer,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierResult,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { ClassifierModels } from "../src/core/classifier-selection.ts";
import type { ContextFile } from "../src/core/context-files-message.ts";
import { canJudgeContextFiles, judgeContextFiles, unrelatedPaths } from "../src/core/context-files-relevance.ts";

const jev: ClassifierModel<ClassifierApi> = {
	type: "classifier",
	id: "jev-latest",
	name: "jev-latest",
	api: "typesafe-system-one",
	provider: "typesafe",
	baseUrl: "",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 64_000,
};
const deployRules: ContextFile = { path: join("/repo", "AGENTS.md"), content: "Deploy with ./deploy.sh." };
const styleRules: ContextFile = { path: join("/home", "agent", "AGENTS.md"), content: "Write short answers." };

/** Classifier models that answer each request through `answer`, and the requests they received. */
function classifierModels(
	answer: (context: ClassifierContext) => Partial<ClassifierResult>,
	available = [jev],
): { models: ClassifierModels; requests: ClassifierContext[] } {
	const requests: ClassifierContext[] = [];
	const fake = {
		getAvailableOfType: async () => available,
		classify: async (
			model: ClassifierModel<ClassifierApi>,
			context: ClassifierContext,
		): Promise<ClassifierResult> => {
			requests.push(context);
			return {
				api: model.api,
				provider: model.provider,
				model: model.id,
				answers: {},
				stopReason: "stop",
				timestamp: 0,
				...answer(context),
			};
		},
	};
	// The fake implements the two methods the judgement calls; the runtime's generic signatures need the cast.
	return { models: fake as unknown as ClassifierModels, requests };
}

function related(probability: number): { answers: Record<string, ClassifierAnswer> } {
	return { answers: { related: { type: "bool", probability } } };
}

// The turn the classifier is shown: reasoning, a line of text and one tool call.
const firstTurn = fauxAssistantMessage(
	[
		fauxThinking("They mean the site."),
		fauxText("Deploying the site."),
		fauxToolCall("bash", { command: "./deploy.sh" }),
	],
	{ stopReason: "toolUse" },
);
const firstSteps = 'Deploying the site.\nbash {"command":"./deploy.sh"}';

describe("judgeContextFiles", () => {
	it("asks one question per file about the request, the first turn's text and tool calls, and that file alone", async () => {
		const { models, requests } = classifierModels(() => related(0.9));
		const judgement = await judgeContextFiles("do it", firstTurn, [deployRules, styleRules], models);

		// The turn's reasoning is not shown.
		expect(requests.map((request) => request.state)).toEqual([
			{ request: "do it", first_steps: firstSteps, instruction_file: "Deploy with ./deploy.sh." },
			{ request: "do it", first_steps: firstSteps, instruction_file: "Write short answers." },
		]);
		expect(requests[0].questions).toEqual({
			related: {
				type: "bool",
				instructions:
					"Is the information in `instruction_file` related to completing the task in `request`, which the agent has started on as `first_steps` shows?",
				criteria: { true: expect.any(String), false: expect.any(String) },
			},
		});
		expect(judgement).toMatchObject({
			classifier: "typesafe/jev-latest",
			files: [
				{ path: deployRules.path, outcome: "judged", probability: 0.9 },
				{ path: styleRules.path, outcome: "judged", probability: 0.9 },
			],
		});
	});

	it("asks nothing and returns undefined without a classifier model", async () => {
		const { models, requests } = classifierModels(() => related(0.1), []);
		expect(await canJudgeContextFiles("deploy the site", models)).toBe(false);
		expect(await judgeContextFiles("deploy the site", firstTurn, [deployRules], models)).toBeUndefined();
		expect(requests).toEqual([]);
	});

	it("asks nothing and returns undefined for a prompt without text", async () => {
		const { models, requests } = classifierModels(() => related(0.1));
		expect(await canJudgeContextFiles(" \n", models)).toBe(false);
		expect(await judgeContextFiles(" \n", firstTurn, [deployRules], models)).toBeUndefined();
		expect(requests).toEqual([]);
	});

	it("can be asked about a prompt with text when a classifier model is available", async () => {
		const { models, requests } = classifierModels(() => related(0.1));
		expect(await canJudgeContextFiles("deploy the site", models)).toBe(true);
		expect(requests).toEqual([]);
	});

	it("counts only a settled no as unrelated: not an unsettled answer, a failed call or a malformed answer", async () => {
		const failed: ContextFile = { path: "/failed/AGENTS.md", content: "failed" };
		const malformed: ContextFile = { path: "/malformed/AGENTS.md", content: "malformed" };
		const { models } = classifierModels(({ state }) => {
			if (state.instruction_file === failed.content) return { stopReason: "error", errorMessage: "HTTP 500" };
			if (state.instruction_file === malformed.content)
				return { answers: { related: { type: "bool", probability: Number.NaN } } };
			return related(state.instruction_file === deployRules.content ? 0.05 : 0.4);
		});
		const judgement = (await judgeContextFiles(
			"what is 2 + 2?",
			firstTurn,
			[deployRules, styleRules, failed, malformed],
			models,
		))!;

		expect(judgement.files).toEqual([
			{ path: deployRules.path, outcome: "judged", probability: 0.05 },
			{ path: styleRules.path, outcome: "judged", probability: 0.4 },
			{ path: failed.path, outcome: "failed", reason: "error", message: "HTTP 500" },
			{ path: malformed.path, outcome: "failed", reason: "malformed" },
		]);
		expect(unrelatedPaths(judgement)).toEqual([deployRules.path]);
	});
});
