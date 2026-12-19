import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getInitialSystemMessage,
	getSystemMessageText,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { completeTask, createPlan, startTasks, type TaskSpec } from "../src/extensions/planning/graph.ts";
import planningExtension from "../src/extensions/planning/index.ts";
import { discoverAgents, discoverBundledAgents } from "../src/extensions/subagent/agents.ts";
import { createSubagentDispatch } from "../src/extensions/subagent/dispatch.ts";
import { emptyUsage, type SingleResult } from "../src/extensions/subagent/runner.ts";
import { registerTeamTools, type SpawnInput, WorkerTeam } from "../src/extensions/subagent/team.ts";
import {
	registerWorkerPrompt,
	WORKER_CONVERSATION_ENV,
	WORKER_FLAG,
} from "../src/extensions/subagent/worker-prompt.ts";
import { workerTools } from "../src/extensions/subagent/worker-tools.ts";
import { createToolSearchExtension } from "../src/extensions/tool-search/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

describe("planned worker request layout", () => {
	const harnesses: Harness[] = [];
	const directories: string[] = [];

	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each([false, true])(
		"assigns a task with optional acceptance criteria: %s and includes earlier results",
		async (withAcceptance) => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-planning-layout-"));
			directories.push(cwd);
			const agentDirectory = join(cwd, "user-agent");
			mkdirSync(join(agentDirectory, "agents"), { recursive: true });
			writeFileSync(
				join(agentDirectory, "agents", "worker.md"),
				"---\nname: worker\ndescription: User override\ntools: read\n---\nUser worker override",
			);
			vi.stubEnv(ENV_AGENT_DIR, agentDirectory);
			vi.stubEnv(WORKER_CONVERSATION_ENV, "");
			expect(discoverAgents(cwd, "user").agents.find((agent) => agent.name === "worker")?.source).toBe("user");
			const dependency: TaskSpec = {
				id: "1",
				name: "Search schema",
				order: 1,
				description: "Define the search result",
			};
			const task: TaskSpec = {
				id: "2",
				name: "Search API",
				order: 2,
				description: "Implement product search",
				...(withAcceptance ? { acceptance: ["API tests pass"] } : {}),
			};
			const createdPlan = createPlan("Searchable product catalog", [dependency, task], "Initial plan");
			const plan = completeTask(
				startTasks(createdPlan, [dependency.id]),
				dependency.id,
				"Schema returns {id, name, price}",
			);
			const sessionManager = SessionManager.inMemory(cwd);
			sessionManager.appendCustomEntry("planning-state", plan);
			const spawned: SpawnInput[] = [];
			vi.spyOn(WorkerTeam.prototype, "spawn").mockImplementation((input) => {
				spawned.push(input);
				const result: SingleResult = {
					agent: input.name,
					agentSource: "builtin",
					task: input.task,
					status: "completed",
					exitCode: 0,
					messages: [],
					stderr: "",
					usage: emptyUsage(),
				};
				return { id: "planned-worker", result: Promise.resolve(result) };
			});
			const parent = await createHarness({ cwd, sessionManager, extensionFactories: [planningExtension] });
			harnesses.push(parent);
			await parent.session.bindExtensions({});
			parent.setResponses([
				// The bundled worker pins a Claude model that the faux provider does not serve, so the call names one it does.
				fauxAssistantMessage(
					fauxToolCall("assign_tasks", {
						revision: plan.revision,
						taskIds: [task.id],
						model: parent.getModel().id,
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("assigned"),
			]);
			await parent.session.prompt("Assign the API task.");
			expect(spawned).toHaveLength(1);
			const assignment = spawned[0];
			const bundled = discoverBundledAgents().find((agent) => agent.name === "worker")!;
			expect(assignment.resolved.agent).toEqual(bundled);
			expect(assignment.defaults.context.mode).toBe("fresh");
			const assignmentText = await assignment.beforeStart!();
			const [heading, ...json] = assignmentText.split("\n");
			expect(heading).toBe("Task assignment notification.");
			expect(JSON.parse(json.join("\n"))).toEqual({
				plan: { objective: plan.objective, tasks: [dependency, task] },
				objective: plan.objective,
				task,
				earlierResults: [{ id: dependency.id, name: dependency.name, output: "Schema returns {id, name, price}" }],
			});
			const extensionsResult = await createTestExtensionsResult([
				(pi) => {
					registerWorkerPrompt(pi);
					registerTeamTools(pi, async () => [], createSubagentDispatch(pi));
				},
				planningExtension,
				createToolSearchExtension(),
			]);
			extensionsResult.runtime.flagValues.set(WORKER_FLAG, true);
			extensionsResult.runtime.flagValues.set("planning-worker", true);
			const tools = workerTools(bundled.tools);
			const child = await createHarness({
				cwd,
				initialActiveToolNames: tools,
				allowedToolNames: tools,
				resourceLoader: {
					...createTestResourceLoader({ extensionsResult }),
					getSystemPrompt: () => assignment.resolved.agent!.systemPrompt,
					getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Project rules" }] }),
				},
			});
			harnesses.push(child);
			await child.session.bindExtensions({});
			const requests: TranscriptContext[] = [];
			child.setResponses([
				(context) => {
					requests.push(structuredClone(context));
					return fauxAssistantMessage("done");
				},
			]);
			await child.session.prompt(assignmentText);
			const head = getInitialSystemMessage(requests[0].messages)!;
			const prompt = getSystemMessageText(head);
			expect(prompt.startsWith(bundled.systemPrompt)).toBe(true);
			expect(prompt.endsWith(`<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`)).toBe(true);
			expect(prompt).not.toMatch(/Project rules|Planned task|User worker override|Searchable product catalog/);
			expect(head.toolsAdded?.map((tool) => tool.name)).toEqual(tools);
			expect(requests[0].messages[1]).toMatchObject({
				role: "user",
				content: [{ type: "text", text: expect.stringContaining("Project rules") }],
			});
			expect(requests[0].messages[2]).toMatchObject({
				role: "user",
				content: [{ type: "text", text: assignmentText }],
			});
		},
	);

	it("restores historical identities and completed state before revising", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-planning-restore-"));
		directories.push(cwd);
		const sessionManager = SessionManager.inMemory(cwd);
		const plan = createPlan("Search", [{ name: "API", description: "Build API", order: 1 }], "Initial");
		plan.tasks[0].spec.id = "old-task";
		plan.tasks[0].state = { status: "done", output: "Built" };
		sessionManager.appendCustomEntry("planning-state", plan);
		const parent = await createHarness({ cwd, sessionManager, extensionFactories: [planningExtension] });
		harnesses.push(parent);
		await parent.session.bindExtensions({});
		parent.setResponses([
			fauxAssistantMessage(
				fauxToolCall("revise_plan", {
					revision: 1,
					reason: "Add verification",
					tasks: [{ ...plan.tasks[0].spec }, { name: "Verify", description: "Verify API", order: 2 }],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("planned"),
		]);
		await parent.session.prompt("Revise the restored plan.");
		const states = sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "planning-state");
		expect(states.at(-1)).toMatchObject({
			data: { tasks: [plan.tasks[0], { spec: { id: "1" }, state: { status: "pending" } }] },
		});
	});

	async function createPlanningHarness() {
		const parent = await createHarness({ extensionFactories: [planningExtension] });
		harnesses.push(parent);
		await parent.session.bindExtensions({});
		return parent;
	}

	it("returns the whole plan with the next ready IDs and rejects an update based on the previous revision", async () => {
		const parent = await createPlanningHarness();
		const tasks = [
			{ name: "Build", description: "Build the API", order: 1 },
			{ name: "Verify", description: "Verify the API", order: 2 },
		];
		parent.setResponses([
			fauxAssistantMessage(fauxToolCall("create_plan", { objective: "Search", tasks }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				fauxToolCall("task_update", { revision: 1, updates: [{ taskId: "1", status: "done", output: "Built" }] }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("task_update", { revision: 1, updates: [{ taskId: "2", status: "running" }] }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("get_plan", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await parent.session.prompt("Build the API and check what is ready.");
		const [, update, stale, refreshed] = parent.session.messages.filter((message) => message.role === "toolResult");
		expect(update.details).toMatchObject({
			plan: {
				revision: 2,
				tasks: [{ state: { status: "done", output: "Built" } }, { state: { status: "pending" } }],
			},
			readyTaskIds: ["2"],
		});
		// Within the byte limit the text is the whole snapshot, with no note.
		expect(update.content).toEqual([{ type: "text", text: JSON.stringify(update.details) }]);
		expect(stale).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("current revision is 2. Retry with the current revision.") }],
		});
		expect(refreshed.details).toMatchObject({
			plan: { revision: 2, tasks: [{ state: { status: "done" } }, { state: { status: "pending" } }] },
			readyTaskIds: ["2"],
		});
	});

	it("saves no update of a batch with a rejected update", async () => {
		const parent = await createPlanningHarness();
		const tasks = [
			{ name: "Build", description: "Build the API", order: 1 },
			{ name: "Verify", description: "Verify the API", order: 2 },
		];
		parent.setResponses([
			fauxAssistantMessage(fauxToolCall("create_plan", { objective: "Search", tasks }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				fauxToolCall("task_update", {
					revision: 1,
					updates: [
						{ taskId: "1", status: "done" },
						{ taskId: "9", status: "running" },
					],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("task_update", {
					revision: 1,
					updates: [
						{ taskId: "1", status: "done" },
						{ taskId: "2", status: "running" },
					],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("get_subagent_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await parent.session.prompt("Finish the build and start verifying.");
		const [, rejected, applied, context] = parent.session.messages.filter((message) => message.role === "toolResult");
		expect(rejected).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Rejected the update of task 9; no update was saved") }],
		});
		expect(applied.details).toMatchObject({
			plan: { revision: 2, tasks: [{ state: { status: "done" } }, { state: { status: "running" } }] },
		});
		const states = parent.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "planning-state");
		expect(states).toMatchObject([{ data: { revision: 1 } }, { data: { revision: 2 } }]);
		// Only the applied batch completed a task, and it gave no output.
		expect(context.details).toMatchObject({
			turns: [{ kind: "user" }, { kind: "task_result", preview: "Completed task 1" }],
		});
	});

	function snapshotText(result: ToolResultMessage): string {
		const part = result.content[0];
		if (part?.type !== "text") throw new Error("Expected a plan snapshot");
		return part.text;
	}

	it("hides finished task details, then all task details, when the plan exceeds the byte limit", async () => {
		const parent = await createPlanningHarness();
		// 12,300 bytes in UTF-8, over the 12,000-byte limit on its own.
		const review = { name: "Review", description: "界".repeat(4100), order: 1 };
		const verify = { name: "Verify", description: "Verify the review", order: 2, paths: ["src"] };
		parent.setResponses([
			fauxAssistantMessage(fauxToolCall("create_plan", { objective: "Review changes", tasks: [review, verify] }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				fauxToolCall("task_update", { revision: 1, updates: [{ taskId: "1", status: "done" }] }),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("planned"),
		]);
		await parent.session.prompt("Plan the review.");
		const [created, updated] = parent.session.messages.filter((message) => message.role === "toolResult");
		// No task is finished, so only every task by title fits.
		expect(JSON.parse(snapshotText(created))).toEqual({
			note: "Task details are hidden to save space. Call get_plan with a taskId to read one task in full.",
			plan: {
				objective: "Review changes",
				revision: 1,
				reason: "Initial implementation plan",
				tasks: [
					{ spec: { id: "1", name: "Review", order: 1 }, state: { status: "pending" } },
					{ spec: { id: "2", name: "Verify", order: 2 }, state: { status: "pending" } },
				],
			},
			readyTaskIds: ["1"],
			workers: [],
		});
		// The done task shows its title only and the unfinished task stays in full.
		expect(JSON.parse(snapshotText(updated))).toEqual({
			note: "Details of finished tasks are hidden to save space. Call get_plan with a taskId to read one task in full.",
			plan: {
				objective: "Review changes",
				revision: 2,
				reason: "Updated task 1",
				tasks: [
					{ spec: { id: "1", name: "Review", order: 1 }, state: { status: "done" } },
					{ spec: { ...verify, id: "2" }, state: { status: "pending" } },
				],
			},
			readyTaskIds: ["2"],
			workers: [],
		});
		for (const result of [created, updated]) {
			expect(result.details).toMatchObject({
				plan: { tasks: [{ spec: { ...review, id: "1" } }, { spec: { ...verify, id: "2" } }] },
			});
		}
	});

	it("cuts the snapshot to a readable prefix when even task titles exceed the byte limit", async () => {
		const parent = await createPlanningHarness();
		const task = { name: "界".repeat(4100), description: "Review the changes", order: 1 };
		parent.setResponses([
			fauxAssistantMessage(fauxToolCall("create_plan", { objective: "Review changes", tasks: [task] }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("planned"),
		]);
		await parent.session.prompt("Plan the review.");
		const result = parent.session.messages.find((message) => message.role === "toolResult");
		if (!result) throw new Error("Expected a plan snapshot");
		expect(result.details).toMatchObject({ plan: { tasks: [{ spec: task }] } });
		const text = snapshotText(result);
		expect(text).toContain("Review changes");
		expect(text).toContain("[Output truncated");
		expect(text).not.toContain(task.name);
	});

	it("creates and revises minimal tasks through the tools", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-planning-minimal-"));
		directories.push(cwd);
		const parent = await createHarness({ cwd, extensionFactories: [planningExtension] });
		harnesses.push(parent);
		const setWidget = vi.fn();
		const setSidePanelSection = vi.fn();
		await parent.session.bindExtensions({ uiContext: createTestUiContext({ setWidget, setSidePanelSection }) });
		const task = { name: "Search API", description: "Implement product search", order: 1 };
		const requests: TranscriptContext[] = [];
		parent.setResponses([
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage(fauxToolCall("create_plan", { objective: "Product search", tasks: [task] }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage(
				fauxToolCall("revise_plan", {
					revision: 1,
					reason: "Clarify the outcome",
					tasks: [{ ...task, id: "1", description: "Implement product search by name" }],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("task_create", { revision: 2, name: "Verify", description: "Verify search", order: 2 }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("planned"),
		]);
		await parent.session.prompt("Plan product search.");
		expect(setWidget).toHaveBeenCalledWith("planning", expect.any(Function), { placement: "aboveEditor" });
		// The same plan also goes to the top of the side panel.
		expect(setSidePanelSection).toHaveBeenCalledWith("planning", expect.any(Function), { order: 0 });
		const states = parent.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "planning-state");
		expect(states).toHaveLength(3);
		const results = parent.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
		expect(results.map((result) => result.toolName)).toEqual(["create_plan", "revise_plan", "task_create"]);
		for (const result of results) {
			expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.details) }]);
		}
		expect(results[0].details).toMatchObject({
			plan: { revision: 1, tasks: [{ spec: { id: "1" } }] },
			readyTaskIds: ["1"],
		});
		expect(results[2].details).toMatchObject({
			plan: { revision: 3, tasks: [{ spec: { id: "1" } }, { spec: { id: "2" } }] },
			readyTaskIds: ["1"],
		});
		expect(states[1]).toMatchObject({
			data: {
				revision: 2,
				tasks: [
					{
						spec: { ...task, id: "1", description: "Implement product search by name" },
						state: { status: "pending" },
					},
				],
			},
		});
		expect(states[2]).toMatchObject({
			data: { revision: 3, tasks: [{ spec: { id: "1" } }, { spec: { id: "2", name: "Verify" } }] },
		});
	});
});
