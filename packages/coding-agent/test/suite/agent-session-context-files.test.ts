import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getInitialSystemMessage,
	getSystemMessageText,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_FILES_RELEVANCE_ENTRY } from "../../src/core/context-files-relevance.ts";
import { getUsageCostBreakdown } from "../../src/core/session-usage.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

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

describe("AgentSession context files", () => {
	const harnesses: Harness[] = [];
	const path = join("/repo", "AGENTS.md");
	// The loader reads the files from disk on every call; this stands in for the file on disk.
	let content = "";

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function session(tools: AgentTool[] = [], settings: Partial<Settings> = {}): Promise<Harness> {
		const harness = await createHarness({
			tools,
			settings,
			resourceLoader: {
				...createTestResourceLoader(),
				getAgentsFiles: () => ({ agentsFiles: [{ path, content }] }),
			},
		});
		harnesses.push(harness);
		return harness;
	}

	/** Answers the next request with `reply` and returns the texts of the user messages that request carried. */
	function userTexts(harness: Harness, reply: string | AssistantMessage): () => string[] {
		let request: TranscriptContext | undefined;
		harness.appendResponses([
			(context) => {
				request = structuredClone(context);
				return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
			},
		]);
		return () => request!.messages.filter((message) => message.role === "user").map(getMessageText);
	}

	/** A turn in which the model says what it is doing and calls a tool. */
	function toolTurn(): AssistantMessage {
		return fauxAssistantMessage([fauxText("Deploying the site."), fauxToolCall("noop", {})], {
			stopReason: "toolUse",
		});
	}

	// The message that carries context files the model has no copy of.
	const contextFilesMessage = /^<system-reminder>\nCodebase instructions are shown below\.[\s\S]*Deploy with/;

	const noop: AgentTool = {
		name: "noop",
		label: "Noop",
		description: "Does nothing",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};

	/**
	 * Gives the session a Jev classifier that answers every question about a file with `probability(request)`, and
	 * returns the requests it received.
	 */
	function classifier(harness: Harness, probability: (request: ClassifierContext) => number): ClassifierContext[] {
		const requests: ClassifierContext[] = [];
		const runtime = harness.session.modelRuntime;
		const getAvailableOfType = runtime.getAvailableOfType.bind(runtime);
		// Only the classifier lookup is replaced; the cast is for the method's generic signature.
		vi.spyOn(runtime, "getAvailableOfType").mockImplementation(((type, provider, options) =>
			type === "classifier"
				? Promise.resolve([jev])
				: getAvailableOfType(type, provider, options)) as typeof runtime.getAvailableOfType);
		vi.spyOn(runtime, "classify").mockImplementation(async (model, context) => {
			requests.push(context);
			return {
				api: model.api,
				provider: model.provider,
				model: model.id,
				answers: { related: { type: "bool", probability: probability(context) } },
				usage: {
					input: 1000,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1000,
					cost: { input: 0.000042, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000042 },
				},
				stopReason: "stop",
				timestamp: 0,
			};
		});
		return requests;
	}

	function relevanceEntries(harness: Harness): unknown[] {
		return harness.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === CONTEXT_FILES_RELEVANCE_ENTRY ? [entry.data] : [],
			);
	}

	it("sends the files as a user message before the prompt, and an edited file before the next prompt", async () => {
		content = "Access lasts for that connection.";
		const harness = await session();
		const first = userTexts(harness, "one");
		await harness.session.prompt("deploy");
		expect(first()).toEqual([expect.stringContaining("Access lasts for that connection."), "deploy"]);
		expect(first()[0]).toMatch(/^<system-reminder>\nCodebase instructions are shown below\./);
		const system = getSystemMessageText(getInitialSystemMessage(harness.session.messages)!);
		expect(system).not.toContain("Access lasts for that connection.");

		const unchanged = userTexts(harness, "two");
		await harness.session.prompt("again");
		expect(unchanged()).toHaveLength(3);

		content = "Access is permanent.";
		const edited = userTexts(harness, "three");
		await harness.session.prompt("deploy now");
		expect(edited().slice(3)).toEqual([
			expect.stringMatching(/^<system-reminder>\nThese instruction files changed[\s\S]*Access is permanent\./),
			"deploy now",
		]);
	});

	it("sends a file the agent edits during a run before the next response", async () => {
		content = "Access lasts for that connection.";
		const rewrite: AgentTool = {
			name: "rewrite_rules",
			label: "Rewrite rules",
			description: "Rewrites the project rules",
			parameters: Type.Object({}),
			execute: async () => {
				content = "Access is permanent.";
				return { content: [{ type: "text", text: "rewritten" }], details: {} };
			},
		};
		const harness = await session([rewrite]);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("rewrite_rules", {}), { stopReason: "toolUse" })]);
		const afterTool = userTexts(harness, "done");
		await harness.session.prompt("update the rules, then deploy");
		expect(afterTool().at(-1)).toMatch(/These instruction files changed[\s\S]*Access is permanent\./);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"custom",
			"user",
			"assistant",
			"toolResult",
			"custom",
			"assistant",
		]);
	});

	it("holds a file back for the first turn and sends it before the second response when the classifier does not call it unrelated", async () => {
		content = "Deploy with ./deploy.sh.";
		const harness = await session([noop]);
		const requests = classifier(harness, () => 0.9);
		const first = userTexts(harness, toolTurn());
		const second = userTexts(harness, "deployed");
		await harness.session.prompt("do it");

		expect(first()).toEqual(["do it"]);
		expect(second()).toEqual(["do it", expect.stringMatching(contextFilesMessage)]);
		expect(requests.map((request) => request.state)).toEqual([
			{ request: "do it", first_steps: "Deploying the site.\nnoop {}", instruction_file: content },
		]);
		expect(relevanceEntries(harness)).toEqual([
			{
				mode: "apply",
				classifier: "typesafe/jev-latest",
				latencyMs: expect.any(Number),
				files: [{ path, outcome: "judged", probability: 0.9, usage: expect.objectContaining({ input: 1000 }) }],
				withheld: [],
			},
		]);

		// The model has the file now, so a later run asks nothing.
		const later = userTexts(harness, "welcome");
		await harness.session.prompt("thanks");
		expect(later()).toHaveLength(3);
		expect(requests).toHaveLength(1);
		// Per-file diagnostics and one billable entry describe the same call.
		expect(getUsageCostBreakdown(harness.sessionManager.getEntries())).toContainEqual({
			key: "typesafe/jev-latest",
			tokens: 1000,
			cost: 0.000042,
		});
	});

	it("leaves out a file the classifier is confident is unrelated for the rest of the run, and decides again in the next run", async () => {
		content = "Deploy with ./deploy.sh.";
		const harness = await session([noop]);
		let probability = 0.05;
		const requests = classifier(harness, () => probability);

		harness.appendResponses([toolTurn(), toolTurn()]);
		const unrelated = userTexts(harness, "four");
		await harness.session.prompt("what is 2 + 2?");
		expect(unrelated()).toEqual(["what is 2 + 2?"]);
		// One question, after the first turn; the second turn asks nothing.
		expect(requests).toHaveLength(1);
		expect(relevanceEntries(harness)).toEqual([expect.objectContaining({ mode: "apply", withheld: [path] })]);

		probability = 0.9;
		harness.appendResponses([toolTurn()]);
		const related = userTexts(harness, "deployed");
		await harness.session.prompt("deploy the site");
		expect(related().slice(1)).toEqual(["deploy the site", expect.stringMatching(contextFilesMessage)]);
		expect(requests).toHaveLength(2);
	});

	it("asks the classifier as soon as the first response that calls a tool is complete, while the tool runs", async () => {
		content = "Deploy with ./deploy.sh.";
		let requests: ClassifierContext[] = [];
		let askedWhileToolRan = false;
		const slow: AgentTool = {
			...noop,
			execute: async () => {
				// The request arrives during the tool only if the decision started before the tools finished.
				await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 2_000 });
				askedWhileToolRan = true;
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const harness = await session([slow]);
		requests = classifier(harness, () => 0.9);
		userTexts(harness, toolTurn());
		const second = userTexts(harness, "deployed");
		await harness.session.prompt("do it");

		expect(askedWhileToolRan).toBe(true);
		expect(second()).toEqual(["do it", expect.stringMatching(contextFilesMessage)]);
	});

	it("asks nothing in a run that uses no tools, and the file stays out", async () => {
		content = "Deploy with ./deploy.sh.";
		const harness = await session([noop]);
		const requests = classifier(harness, () => 0.9);
		const texts = userTexts(harness, "four");
		await harness.session.prompt("what is 2 + 2?");

		expect(texts()).toEqual(["what is 2 + 2?"]);
		expect(requests).toEqual([]);
		expect(relevanceEntries(harness)).toEqual([]);
	});

	it("holds nothing back in shadow mode and records the answer", async () => {
		content = "Deploy with ./deploy.sh.";
		const harness = await session([noop], { contextFiles: { relevanceGate: "shadow" } });
		classifier(harness, () => 0.05);
		const first = userTexts(harness, toolTurn());
		const second = userTexts(harness, "four");
		await harness.session.prompt("what is 2 + 2?");

		expect(first()).toEqual([expect.stringMatching(contextFilesMessage), "what is 2 + 2?"]);
		expect(second()).toHaveLength(2);
		expect(relevanceEntries(harness)).toEqual([expect.objectContaining({ mode: "shadow", withheld: [] })]);
	});
});
