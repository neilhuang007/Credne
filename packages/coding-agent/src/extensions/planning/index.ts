// Coordinates persisted plans and background workers with automatic task completion.
import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
	NormalizedBuildSystemPromptOptions,
	ToolRenderContext,
} from "../../core/extensions/types.ts";
import { MAIN_AGENT_PROMPT } from "../../core/main-agent-prompt.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { formatToolCallWithArgs } from "../../core/tools/render-utils.ts";
import { truncateHead } from "../../core/tools/truncate.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { type AgentConfig, discoverBundledAgents } from "../subagent/agents.ts";
import { captureSubagentContext, listSubagentContext, turnSchema } from "../subagent/context.ts";
import {
	createSubagentDispatch,
	dispatchModelSchema,
	dropBlankSelections,
	reasoningEffortSchema,
} from "../subagent/dispatch.ts";
import { type ModelTier, modelTierSchema } from "../subagent/model-tiers.ts";
import { type DispatchDefaults, getFinalOutput, type SingleResult } from "../subagent/runner.ts";
import {
	type AssignmentInput,
	getWorkerTeam,
	revealTools,
	type WorkerTeam,
	workerToolHints,
} from "../subagent/team.ts";
import { classifyTiers, type TierRequest, withRating } from "../subagent/tier-classifier.ts";
import {
	completeTask,
	createPlan,
	failTask,
	type Plan,
	queueTasks,
	reopenTask,
	revisePlan,
	selectReadyTasks,
	startQueuedTask,
	startTasks,
	type Task,
	type TaskSpec,
	updateTasks,
	validatePersistedPlan,
} from "./graph.ts";
import { PLANNING_GUIDANCE } from "./guidance.ts";
import { planSchema, revisionSchema, taskCreateSchema, taskRevisionSchema, taskUpdateSchema } from "./schema.ts";
import { PlanningSection, PlanningWidget, sharedTaskSpinner } from "./widget.ts";

const toolNames = [
	"enter_plan_mode",
	"create_plan",
	"task_create",
	"task_update",
	"revise_plan",
	"get_plan",
	"assign_tasks",
	"assign_task",
	"cancel_tasks",
	"get_subagent_context",
	"checkpoint_context",
];
// Active and callable from the start, but left out of requests until the branch enters planning.
const PLAN_MODE_TOOLS = [
	"create_plan",
	"task_create",
	"task_update",
	"revise_plan",
	"get_plan",
	"assign_tasks",
	"assign_task",
	"cancel_tasks",
];
// enter_plan_mode's loadout change until the branch enters planning.
const HIDE_PLAN_MODE_TOOLS = { hiddenDeclarations: PLAN_MODE_TOOLS };
const MAX_PLANNING_OUTPUT_BYTES = 12_000;
// Codex rejects uniqueItems in tool declarations. Validate distinct IDs before changing worker state.
const taskIdsSchema = Type.Array(Type.String(), { minItems: 1, maxItems: 4, description: "Distinct task IDs." });

interface WorkerJob {
	id: string;
	background: boolean;
	team: WorkerTeam;
	result: Promise<SingleResult>;
}

/** What a planning tool result holds: the plan (or one task of it), the ready task IDs and the assigned workers. */
interface PlanSnapshot {
	plan: Plan | undefined;
	readyTaskIds: string[];
	workers: { taskId: string; workerId: string }[];
}

/** Registers the default planning workflow for the main agent. */
export default function planningExtension(pi: ExtensionAPI): void {
	const dispatch = createSubagentDispatch(pi);
	let plan: Plan | undefined;
	// Whether this branch entered planning or has a plan; restore() reads it from the branch.
	let planOpen = false;
	let generation = 0;
	let isTransitioning = false;
	const jobs = new Map<string, WorkerJob>();
	const workerPlans = new Map<string, string>();
	const foregroundCalls = new Set<string>();
	const isWorker = () => pi.getFlag("planning-worker") === true;

	pi.registerFlag("planning-worker", {
		type: "boolean",
		default: false,
		description: "Internal planning worker session",
	});
	pi.registerFlag("planning-model", {
		type: "string",
		description: "Default planning worker model ID or unique name",
	});

	function requireMain(): void {
		if (isWorker()) throw new Error("Planning workers cannot invoke planning tools");
		if (isTransitioning) throw new Error("Session transition in progress");
	}

	function requirePlan(revision?: number): Plan {
		requireMain();
		if (!plan) throw new Error("Create a plan first");
		if (revision !== undefined && revision !== plan.revision)
			throw new Error(
				`Stale revision ${revision}; current revision is ${plan.revision}. Retry with the current revision.`,
			);
		return plan;
	}

	function snapshot(taskId?: string) {
		const details: PlanSnapshot = {
			plan: taskId ? onlyTask(requirePlan(), taskId) : plan,
			readyTaskIds: plan ? selectReadyTasks(plan).map((task) => task.spec.id) : [],
			workers: [...jobs].map(([taskId, job]) => ({ taskId, workerId: job.id })),
		};
		// Only a whole plan has details to hide; one task is shown in full or cut.
		const text = renderSnapshot(details, taskId ? [] : hiddenDetailForms(details));
		return { content: [{ type: "text" as const, text }], details };
	}

	function save(next: Plan, ctx: ExtensionContext): void {
		plan = next;
		pi.appendEntry("planning-state", next);
		if (ctx.hasUI) showPlan(next, ctx.ui);
		// A plan made by calling create_plan directly also needs the tools that change it.
		openPlanMode();
	}

	/** Reveals the plan tools on the first call; returns their listing for the revealing result. */
	function openPlanMode(): string | undefined {
		if (planOpen) return undefined;
		planOpen = true;
		return listPlanTools();
	}

	/** Re-runs the loadout hooks and lists the active plan tools (see revealTools). */
	function listPlanTools(): string | undefined {
		return revealTools(pi, PLAN_MODE_TOOLS, "Here are the relevant tools for planning:");
	}

	/**
	 * Sets the closing section that re-sends the plan tool listing and the examples, which a
	 * compaction removed from context with the result that delivered them.
	 */
	function resendGuidance(options: NormalizedBuildSystemPromptOptions): void {
		// Plan mode is open, so the loadout hooks listPlanTools re-runs change nothing.
		const listing = listPlanTools();
		options.closingSections.planning_tools = listing ? `${listing}\n\n${PLANNING_GUIDANCE}` : PLANNING_GUIDANCE;
	}

	// The widget above the input box and the side panel section show the same plan; the widget
	// renders nothing while the panel is open.
	function showPlan(next: Plan, ui: ExtensionUIContext): void {
		const spinnerFor = sharedTaskSpinner(next);
		const workerOf = (taskId: string) => {
			const job = jobs.get(taskId);
			return job?.team.getIdentity(job.id);
		};
		ui.setWidget(
			"planning",
			(tui, theme) => new PlanningWidget(next, tui, theme, spinnerFor(tui, theme), () => ui.isSidePanelOpen()),
			{ placement: "aboveEditor" },
		);
		ui.setSidePanelSection(
			"planning",
			(tui, theme) => new PlanningSection(next, theme, spinnerFor(tui, theme), workerOf),
			{ order: 0 },
		);
	}

	async function drainWorkers(reason: "replace-plan" | "leave-session"): Promise<void> {
		generation++;
		const stopping = [...jobs.values()];
		if (reason === "replace-plan") await Promise.all(stopping.map((job) => job.team.cancel(job.id)));
		else await Promise.all([...new Set(stopping.map((job) => job.team))].map((team) => team.dispose()));
		jobs.clear();
		workerPlans.clear();
	}

	async function stopWorkers(_event: unknown, ctx: ExtensionContext): Promise<void> {
		isTransitioning = true;
		try {
			await drainWorkers("leave-session");
			if (!plan) return;
			let stopped = plan;
			for (const task of stopped.tasks) {
				if (task.state.status === "running" || task.state.status === "queued")
					stopped = failTask(
						stopped,
						task.spec.id,
						"Worker stopped for session transition; inspect files before retrying",
					);
			}
			if (stopped !== plan) save(stopped, ctx);
		} finally {
			isTransitioning = false;
		}
	}

	async function restore(ctx: ExtensionContext): Promise<void> {
		isTransitioning = true;
		try {
			// Replacement context already belongs to the new branch; never persist the previous plan here.
			await drainWorkers("leave-session");
			plan = undefined;
		} finally {
			isTransitioning = false;
		}
		if (ctx.hasUI) {
			ctx.ui.setWidget("planning", undefined);
			ctx.ui.setSidePanelSection("planning", undefined);
		}
		// A worker has no plan of its own; its tool allowlist leaves the planning tools undeclared.
		if (isWorker()) return;
		const branch = ctx.sessionManager.getBranch();
		const opened = branch.some(
			(entry) =>
				(entry.type === "custom" && entry.customType === "planning-state") ||
				(entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "enter_plan_mode" &&
					!entry.message.isError),
		);
		if (opened !== planOpen) {
			planOpen = opened;
			pi.setActiveTools(pi.getActiveTools());
		}
		const entry = branch.findLast((entry) => entry.type === "custom" && entry.customType === "planning-state");
		if (!entry || entry.type !== "custom") return;
		// Session entries are a disk input boundary and must pass the persisted schema.
		if (!Value.Check(planSchema, entry.data)) {
			if (ctx.hasUI) ctx.ui.notify("Ignored invalid persisted planning state", "warning");
			return;
		}
		let restored: Plan = entry.data;
		// Validate task invariants as well as the serialized shape before trusting disk state.
		try {
			validatePersistedPlan(restored);
			for (const task of restored.tasks) {
				if (task.state.status === "running" || task.state.status === "queued")
					restored = failTask(
						restored,
						task.spec.id,
						"Worker interrupted by session transition or restart; review files before retrying",
					);
			}
			save(restored, ctx);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Ignored invalid planning state: ${String(error)}`, "warning");
		}
	}

	function launch(
		spec: TaskSpec,
		target: { kind: "new"; agent: AgentConfig; defaults: DispatchDefaults } | { kind: "existing"; workerId: string },
		background: boolean,
		ctx: ExtensionContext,
	): WorkerJob {
		const workerGeneration = generation;
		let hasReturned = false;
		const team = getWorkerTeam(pi, ctx);
		let workerId: string;
		const assignment: AssignmentInput = {
			task: spec.name,
			beforeStart() {
				const current = requirePlan();
				const task = current.tasks.find((task) => task.spec.id === spec.id);
				if (
					workerGeneration !== generation ||
					jobs.get(spec.id)?.id !== workerId ||
					!task ||
					JSON.stringify(task.spec) !== JSON.stringify(spec)
				)
					throw new Error("This worker assignment is no longer current");
				if (task.state.status === "queued") save(startQueuedTask(current, spec.id), ctx);
				else if (task.state.status !== "running") throw new Error(`Task ${spec.id} is not assigned`);
				const active = requirePlan();
				const definition = {
					objective: active.objective,
					tasks: active.tasks.filter((task) => task.state.status !== "superseded").map((task) => task.spec),
				};
				const fingerprint = JSON.stringify(definition);
				const context = workerPlans.get(workerId) === fingerprint ? undefined : definition;
				workerPlans.set(workerId, fingerprint);
				return renderAssignment(active, spec, context);
			},
			beforeResume() {
				const current = requirePlan();
				const task = current.tasks.find((task) => task.spec.id === spec.id);
				if (
					workerGeneration !== generation ||
					jobs.get(spec.id)?.id !== workerId ||
					!task ||
					JSON.stringify(task.spec) !== JSON.stringify(spec) ||
					task.state.status === "superseded"
				)
					throw new Error("This worker assignment is no longer current. Assign a ready task again.");
				const reopened =
					task.state.status === "done"
						? reopenTask(current, spec.id, "Main agent requested further worker discussion or implementation")
						: current;
				save(startTasks(reopened, [spec.id]), ctx);
			},
			onResult(result, resultWorkerId) {
				if (workerGeneration !== generation || !plan || jobs.get(spec.id)?.id !== resultWorkerId) return;
				const status = plan.tasks.find((task) => task.spec.id === spec.id)?.state.status;
				if (status !== "running" && status !== "queued") return;
				if (result.status !== "completed") workerPlans.delete(resultWorkerId);
				const output =
					getFinalOutput(result.messages) || result.errorMessage || result.stderr || "Worker returned no output";
				const triggerTurn = job.background || hasReturned;
				hasReturned = true;
				const completed = result.status === "completed";
				const next = completed ? completeTask(plan, spec.id, output) : failTask(plan, spec.id, output);
				save(next, ctx);
				pi.sendMessage(
					{
						customType: "planning-result",
						content: `${bounded(
							`Plan r${next.revision}: task ${spec.id} ${completed ? "done" : "failed"}. Worker ${resultWorkerId}: ${result.status}.\n${output}`,
						)}\nUsage: ${JSON.stringify(result.usage)}`,
						display: true,
						details: { revision: next.revision, taskId: spec.id, workerId: resultWorkerId, result },
					},
					{ triggerTurn, deliverAs: "followUp" },
				);
			},
		};
		const worker =
			target.kind === "existing"
				? team.assign(target.workerId, assignment)
				: team.spawn({
						...assignment,
						name: spec.id,
						defaults: target.defaults,
						resolved: { agent: target.agent, available: [target.agent], cwd: ctx.cwd },
					});
		workerId = worker.id;
		const job = { id: worker.id, team, result: worker.result, background };
		jobs.set(spec.id, job);
		return job;
	}

	// Claude Code TaskCreate, TaskUpdate and TaskList adapted to the snapshots returned here; the enter_plan_mode
	// description is Credne's own wording. The task_update "Fields You Can Update" and "Examples" headings come from
	// Claude Code's TaskUpdate description (2.1.173); the sentences under them and the batch shape are Credne's own
	// wording. The first get_plan bullet follows the shape of Claude Code's Read tool rule "Do NOT re-read a file you
	// just edited to verify".
	pi.registerTool({
		name: "enter_plan_mode",
		label: "Enter planning",
		description: "Shows the planning tools and examples of high-quality and low-quality plans.",
		parameters: Type.Object({}),
		executionMode: "sequential",
		prepareLoadout: () => (planOpen ? undefined : HIDE_PLAN_MODE_TOOLS),
		async execute(_id, _args, _signal, _update, ctx) {
			requireMain();
			const revealed = openPlanMode();
			const snapshotResult = snapshot();
			const result = revealed
				? { ...snapshotResult, content: [{ type: "text" as const, text: revealed }, ...snapshotResult.content] }
				: snapshotResult;
			if (ctx.sessionManager.getBranch().some(deliversGuidance)) return result;
			// Persist before returning so another call in this batch cannot insert the examples again.
			pi.appendEntry("planning-examples-shown");
			return { ...result, content: [{ type: "text", text: PLANNING_GUIDANCE }, ...result.content] };
		},
	});

	pi.registerTool({
		name: "create_plan",
		label: "Create plan",
		description: `Use this tool to create a structured task list for your current coding session. This helps you track progress, organize complex tasks, and demonstrate thoroughness to the user.
It also helps the user understand the progress of the task and overall progress of their requests.

## When to Use This Tool

Use this tool proactively in these scenarios:

- Complex multi-step tasks - When a task requires 3 or more distinct steps or actions
- Non-trivial and complex tasks - Tasks that require careful planning or multiple operations
- Plan mode - When using plan mode, create a task list to track the work
- User explicitly requests todo list - When the user directly asks you to use the todo list
- User provides multiple tasks - When users provide a list of things to be done (numbered or comma-separated)
- After receiving new instructions - Immediately capture user requirements as tasks
- When you start working on a task - Mark it as running BEFORE beginning work
- After completing a task - Mark it as done and add any new follow-up tasks discovered during implementation

## When NOT to Use This Tool

Skip using this tool when:
- There is only a single, straightforward task
- The task is trivial and tracking it provides no organizational benefit
- The task can be completed in less than 3 trivial steps
- The task is purely conversational or informational

NOTE that you should not use this tool if there is only one trivial task to do. In this case you are better off just doing the task directly.

All tasks are created with status \`pending\`.

## Tips

- Create tasks with clear, specific names that describe the outcome`,
		parameters: Type.Object({
			objective: Type.String({ description: "Overall outcome the plan should achieve." }),
			tasks: Type.Array(taskCreateSchema, {
				description: "Tasks needed to achieve the objective; IDs are generated.",
			}),
		}),
		executionMode: "sequential",
		async execute(_id, args, _signal, _update, ctx) {
			requireMain();
			if (plan?.tasks.some((task) => task.state.status !== "done" && task.state.status !== "superseded"))
				throw new Error("An unfinished plan already exists; revise it instead");
			const next = createPlan(args.objective, args.tasks, "Initial implementation plan");
			await drainWorkers("replace-plan");
			save(next, ctx);
			return snapshot();
		},
	});
	pi.registerTool({
		name: "task_create",
		label: "Create task",
		description: "Add a task to the plan. The harness generates and returns its ID.",
		parameters: Type.Object(
			{ revision: revisionSchema, ...taskCreateSchema.properties },
			{ additionalProperties: false },
		),
		executionMode: "sequential",
		async execute(_id, args, _signal, _update, ctx) {
			const { revision, ...spec } = args;
			const current = requirePlan(revision);
			save(
				revisePlan(
					current,
					[...current.tasks.filter((task) => task.state.status !== "superseded").map((task) => task.spec), spec],
					"Added task",
				),
				ctx,
			);
			return snapshot();
		},
	});
	pi.registerTool({
		name: "task_update",
		label: "Update task",
		description: `Use this tool to update tasks in the task list. One call can update several tasks, applied in order, and returns the whole plan.

## When to Use This Tool

**Mark tasks as resolved:**
- When you have completed the work described in a task
- When a task is no longer needed or has been superseded

- ONLY mark a task as done when you have FULLY accomplished it
- If you encounter errors, blockers, or cannot finish, keep the task as running
- When blocked, create a new task describing what needs to be resolved
- Never mark a task as done if:
  - Tests are failing
  - Implementation is partial
  - You encountered unresolved errors
  - You couldn't find necessary files or dependencies

**Update task details:**
- When requirements change or become clearer

## Fields You Can Update

Each update needs \`taskId\` and only the fields you are changing.

## Status Workflow

Status progresses: \`pending\` → \`running\` → \`done\`

## Examples

Mark a task as done and start the next one:
\`\`\`json
{"revision": 4, "updates": [{"taskId": "1", "status": "done"}, {"taskId": "2", "status": "running"}]}
\`\`\`

Change a task's description:
\`\`\`json
{"revision": 5, "updates": [{"taskId": "3", "description": "Cover the empty-input case"}]}
\`\`\``,
		parameters: taskUpdateSchema,
		executionMode: "sequential",
		async execute(_id, args, _signal, _update, ctx) {
			const current = requirePlan(args.revision);
			for (const { taskId } of args.updates) {
				const status = current.tasks.find((task) => task.spec.id === taskId)?.state.status;
				if (jobs.has(taskId) && (status === "running" || status === "queued"))
					throw new Error(`Wait for the assigned worker to settle or cancel it before updating task ${taskId}`);
			}
			save(updateTasks(current, args.updates), ctx);
			for (const { taskId } of args.updates) jobs.delete(taskId);
			return snapshot();
		},
	});
	pi.registerTool({
		name: "revise_plan",
		label: "Revise plan",
		description:
			"Replace the active task list. Use returned IDs to retain existing tasks; omit IDs for new tasks generated by the harness.",
		parameters: Type.Object({
			revision: revisionSchema,
			reason: Type.String({ minLength: 1, description: "Why the plan is changing." }),
			tasks: Type.Array(taskRevisionSchema, {
				description:
					"Complete replacement task list. Use existing returned IDs to retain tasks; omit IDs for new tasks.",
			}),
		}),
		executionMode: "sequential",
		async execute(_id, args, _signal, _update, ctx) {
			save(revisePlan(requirePlan(args.revision), args.tasks, args.reason), ctx);
			return snapshot();
		},
	});
	pi.registerTool({
		name: "get_plan",
		label: "Get plan",
		description: `Use this tool to list all tasks in the task list.

- Do NOT call get_plan after another planning tool to verify a change or to find your next task — that call would have errored if the change failed, and its result is the current plan.
- Use it only when the plan is no longer in your context.`,
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: "Task ID to inspect; omit to return the whole plan." })),
		}),
		async execute(_id, args) {
			requireMain();
			return snapshot(args.taskId);
		},
	});
	pi.registerTool({
		name: "checkpoint_context",
		label: "Mark context milestone",
		description: "Record a named context checkpoint without changing task status.",
		parameters: Type.Object({
			name: Type.String({ minLength: 1, maxLength: 120 }),
			description: Type.Optional(Type.String({ maxLength: 2000 })),
		}),
		executionMode: "sequential",
		async execute(_id, args) {
			requireMain();
			if (!args.name.trim()) throw new Error("A context milestone requires a meaningful name");
			return {
				content: [
					{ type: "text", text: `Step complete: ${args.name}${args.description ? `\n${args.description}` : ""}` },
				],
				details: args,
			};
		},
	});
	pi.registerTool({
		name: "get_subagent_context",
		label: "Get subagent context",
		description: "List context checkpoints for the subagent turn parameter.",
		parameters: Type.Object({}),
		async execute(_id, _args, _signal, _update, ctx) {
			requireMain();
			const details = listSubagentContext(ctx);
			return { content: [{ type: "text", text: bounded(JSON.stringify(details, null, 2)) }], details };
		},
	});

	function renderAssignmentCall(name: "assign_tasks" | "assign_task") {
		return (args: unknown, theme: Theme, context: ToolRenderContext<unknown, unknown>) => {
			const text = formatToolCallWithArgs(name, args, theme, context.expanded);
			const hints =
				!context.expanded && context.isPartial && foregroundCalls.has(context.toolCallId)
					? workerToolHints(context, true)
					: "";
			return new Text(hints ? `${text}\n${theme.fg("muted", `(${hints})`)}` : text, 0, 0);
		};
	}

	function updateAssignmentWait(
		toolCallId: string,
		ctx: ExtensionContext,
		onUpdate: AgentToolUpdateCallback<undefined> | undefined,
	) {
		if (ctx.mode !== "tui" || !onUpdate) return undefined;
		return (waiting: boolean) => {
			if (waiting) foregroundCalls.add(toolCallId);
			else foregroundCalls.delete(toolCallId);
			onUpdate({ content: [], details: undefined });
		};
	}

	pi.registerTool({
		name: "assign_tasks",
		label: "Assign tasks",
		description:
			"Assign ready tasks to new workers. Returns worker IDs; successful results complete tasks automatically. Model, tier, reasoningEffort, and turn apply to the batch.",
		parameters: Type.Object({
			revision: revisionSchema,
			taskIds: taskIdsSchema,
			background: Type.Optional(
				Type.Boolean({
					default: true,
					description: "Return immediately when true; wait for all first run results when false.",
				}),
			),
			model: dispatchModelSchema,
			tier: Type.Optional(modelTierSchema),
			reasoningEffort: Type.Optional(reasoningEffortSchema),
			turn: Type.Optional(turnSchema),
		}),
		// A blank model also lets --planning-model apply, as an omitted one does.
		prepareArguments: dropBlankSelections,
		executionMode: "sequential",
		renderCall: renderAssignmentCall("assign_tasks"),
		async execute(toolCallId, args, signal, onUpdate, ctx) {
			const current = requirePlan(args.revision);
			if (signal?.aborted) throw new Error("Task assignment aborted before starting");
			const configuredModel = args.model ?? pi.getFlag("planning-model");
			// CLI flags are an external configuration boundary.
			if (configuredModel !== undefined && typeof configuredModel !== "string")
				throw new Error("Planning model must be a model ID or name");
			const agent = discoverBundledAgents().find((candidate) => candidate.name === "worker");
			if (!agent) throw new Error("The worker agent profile is unavailable.");
			const context = captureSubagentContext(args.turn, ctx);
			// Each task is rated on its own, so the tasks of one call can run at different tiers. A model or tier
			// chosen for the call applies to all of them and skips the rating.
			const requests = args.taskIds.map((id) =>
				plannedTierRequest(current, id, agent, { model: configuredModel, tier: args.tier }),
			);
			const ratings = await classifyTiers(pi, dispatch, requests, ctx, signal);
			if (signal?.aborted) throw new Error("Task assignment aborted before starting");
			const resolved = ratings.map((rating) =>
				dispatch.resolveWithChoice(
					{ model: configuredModel, tier: args.tier, reasoningEffort: args.reasoningEffort },
					ctx,
					// The rated tier replaces the profile's tier, and the rated effort the effort of its tier row;
					// neither is a choice of the caller, so an explicit model, tier or reasoningEffort still wins.
					withRating(agent, rating),
				),
			);
			const background = args.background ?? true;
			// Workers may have reported while the classifier ran, so queue the tasks on the plan as it is now.
			const next = queueTasks(requirePlan(args.revision), args.taskIds);
			save(next, ctx);
			const dispatched = args.taskIds.map((taskId, index) => {
				const { model, thinkingLevel, requestedThinkingLevel } = resolved[index];
				const job = launch(
					next.tasks.find((task) => task.spec.id === taskId)!.spec,
					{
						kind: "new",
						agent,
						defaults: {
							model,
							thinkingLevel,
							requestedThinkingLevel,
							context,
							extraArgs: ["--planning-worker", "--subagent-worker"],
						},
					},
					background,
					ctx,
				);
				return { job, worker: { taskId, workerId: job.id, model, thinkingLevel } };
			});
			const workers = dispatched.map(({ worker }) => worker);
			const completed = background
				? undefined
				: await waitForWorkers(
						dispatched.map(({ job }) => job),
						signal,
						updateAssignmentWait(toolCallId, ctx, onUpdate),
					);
			const results = completed?.map((result, index) => ({
				...workers[index],
				status: result.status,
				output: getFinalOutput(result.messages),
				usage: result.usage,
				errorMessage: result.errorMessage,
			}));
			const result = snapshot();
			const assignment = { workers, turn: args.turn ?? 0, background: completed === undefined };
			return {
				content: [...result.content, { type: "text", text: bounded(JSON.stringify({ ...assignment, results })) }],
				details: { ...result.details, assignment, results },
			};
		},
	});
	pi.registerTool({
		name: "assign_task",
		label: "Assign task to worker",
		description:
			"Queue a ready task for an existing worker. Appends task details and the plan when new or changed after its current run finishes.",
		parameters: Type.Object({
			revision: revisionSchema,
			taskId: Type.String(),
			workerId: Type.String(),
			background: Type.Optional(
				Type.Boolean({
					default: true,
					description: "Return immediately when true; wait for the result when false.",
				}),
			),
		}),
		executionMode: "sequential",
		renderCall: renderAssignmentCall("assign_task"),
		async execute(toolCallId, args, signal, onUpdate, ctx) {
			const current = requirePlan(args.revision);
			if (signal?.aborted) throw new Error("Task assignment aborted before starting");
			const team = getWorkerTeam(pi, ctx);
			const worker = team.list("delegates").find((worker) => worker.id === args.workerId);
			if (!worker || worker.status === "cancelled") throw new Error("Choose an available worker from list_agents");
			if (worker.unavailableReason) throw new Error(worker.unavailableReason);
			const next = queueTasks(current, [args.taskId]);
			save(next, ctx);
			const background = args.background ?? true;
			const job = launch(
				next.tasks.find((task) => task.spec.id === args.taskId)!.spec,
				{ kind: "existing", workerId: args.workerId },
				background,
				ctx,
			);
			const completed = background
				? undefined
				: (await waitForWorkers([job], signal, updateAssignmentWait(toolCallId, ctx, onUpdate)))?.[0];
			const result = snapshot();
			const assignment = {
				taskId: args.taskId,
				workerId: job.id,
				background: job.background,
				status: completed?.status ?? "queued",
				output: completed ? getFinalOutput(completed.messages) : undefined,
			};
			const notice = team.lowContextNotice(args.workerId, ctx);
			return {
				content: [
					...result.content,
					{ type: "text", text: JSON.stringify(assignment) },
					...(notice ? [{ type: "text" as const, text: notice }] : []),
				],
				details: { ...result.details, assignment },
			};
		},
	});
	pi.registerTool({
		name: "cancel_tasks",
		label: "Cancel tasks",
		description: "Stop the selected tasks' workers and their queued assignments; wait until they exit.",
		parameters: Type.Object({ revision: revisionSchema, taskIds: taskIdsSchema }),
		executionMode: "sequential",
		async execute(_id, args) {
			requirePlan(args.revision);
			if (new Set(args.taskIds).size !== args.taskIds.length) throw new Error("Cancel requires distinct task IDs");
			const selected = args.taskIds.map((id) => {
				const job = jobs.get(id);
				const status = plan?.tasks.find((task) => task.spec.id === id)?.state.status;
				if (!job || (status !== "running" && status !== "queued")) throw new Error(`No assigned worker for ${id}`);
				return job;
			});
			await Promise.all(selected.map((job) => job.team.cancel(job.id)));
			return snapshot();
		},
	});
	pi.on("tool_call", async (event) => {
		if (isWorker() && toolNames.includes(event.toolName))
			return { block: true, reason: "Planning workers cannot invoke planning tools" };
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (!pi.getActiveTools().includes("enter_plan_mode")) return;
		// A named section rather than a replaced prompt: a replaced prompt is rebuilt at the head of
		// every request, so later prompt and tool changes could not be appended and would discard
		// the provider's prompt cache. Workers leave enter_plan_mode out of their tools.
		event.systemPromptOptions.sections.planning = MAIN_AGENT_PROMPT.planning;
		if (planOpen) {
			const branch = ctx.sessionManager.getBranch();
			const delivered = branch.findIndex(deliversGuidance);
			if (delivered >= 0 && branch.findLastIndex((entry) => entry.type === "compaction") > delivered)
				resendGuidance(event.systemPromptOptions);
		}
	});
	// The compaction about to be stored follows every entry of the branch, so it removes the
	// guidance whenever an entry delivered it. The section goes into the compacted context's prompt.
	pi.on("session_before_compact", async (event) => {
		if (planOpen && pi.getActiveTools().includes("enter_plan_mode") && event.branchEntries.some(deliversGuidance))
			resendGuidance(event.systemPromptOptions);
	});
	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));
	pi.on("session_before_switch", stopWorkers);
	pi.on("session_before_fork", stopWorkers);
	pi.on("session_before_tree", stopWorkers);
	pi.on("session_shutdown", stopWorkers);
}

/** Whether the entry delivered the planning examples: the first enter_plan_mode call's marker, or a successful result. */
function deliversGuidance(entry: SessionEntry): boolean {
	return (
		(entry.type === "custom" && entry.customType === "planning-examples-shown") ||
		(entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.toolName === "enter_plan_mode" &&
			!entry.message.isError)
	);
}

async function waitForWorkers(
	jobs: WorkerJob[],
	parentSignal: AbortSignal | undefined,
	onWaitChange: ((waiting: boolean) => void) | undefined,
): Promise<SingleResult[] | undefined> {
	return jobs[0].team.waitInForeground(
		parentSignal,
		async (signal) => {
			let cancellation: Promise<void> | undefined;
			const cancel = () => {
				cancellation ??= Promise.all(jobs.map((job) => job.team.interruptAssignments(job.id))).then(() => {});
				void cancellation.catch(() => {});
			};
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });
			try {
				return await Promise.all(jobs.map((job) => job.result));
			} finally {
				signal?.removeEventListener("abort", cancel);
				await cancellation;
			}
		},
		() => {
			for (const job of jobs) job.background = true;
		},
		onWaitChange,
	);
}

/** What the tier classifier is asked about one task of a plan: the task itself, with the objective and step names as background. */
function plannedTierRequest(
	plan: Plan,
	taskId: string,
	agent: AgentConfig,
	choice: { model?: string; tier?: ModelTier },
): TierRequest | undefined {
	const task = plan.tasks.find((candidate) => candidate.spec.id === taskId);
	if (!task) return undefined;
	const steps = plan.tasks
		.filter((candidate) => candidate.state.status !== "superseded")
		.map((candidate) => candidate.spec)
		.sort((left, right) => left.order - right.order);
	return {
		agent,
		work: { kind: "planned", objective: plan.objective, plan: steps.map((step) => step.name), task: task.spec },
		model: choice.model,
		tier: choice.tier,
	};
}

/** Supplies the assignment and only includes the full plan when it is new to the worker. */
function renderAssignment(
	plan: Plan,
	spec: TaskSpec,
	definition: { objective: string; tasks: TaskSpec[] } | undefined,
): string {
	const earlierResults = plan.tasks.flatMap((task) =>
		task.spec.order < spec.order && task.state.status === "done"
			? [{ id: task.spec.id, name: task.spec.name, output: task.state.output }]
			: [],
	);
	return `Task assignment notification.\n${JSON.stringify(
		{ plan: definition, objective: plan.objective, task: spec, earlierResults },
		null,
		2,
	)}`;
}

/** The plan with only the given task, for a snapshot of one task. */
function onlyTask(plan: Plan, taskId: string): Plan {
	const selected = plan.tasks.find((task) => task.spec.id === taskId);
	if (!selected) throw new Error(`Unknown task ${taskId}`);
	return { ...plan, tasks: [selected] };
}

/**
 * The model-facing text of a snapshot: the compact JSON of the first of the snapshot and its smaller forms that fits the
 * limit, otherwise complete lines of the formatted snapshot with a truncation notice.
 */
function renderSnapshot(details: PlanSnapshot, smallerForms: (() => object)[]): string {
	for (const form of [() => details, ...smallerForms]) {
		const text = JSON.stringify(form());
		if (Buffer.byteLength(text) <= MAX_PLANNING_OUTPUT_BYTES) return text;
	}
	// truncateHead keeps complete lines. Preserve a readable prefix when no form fits on one line.
	return bounded(JSON.stringify(details, null, 2));
}

const finishedDetailsNote =
	"Details of finished tasks are hidden to save space. Call get_plan with a taskId to read one task in full.";
const taskDetailsNote = "Task details are hidden to save space. Call get_plan with a taskId to read one task in full.";

/**
 * Smaller forms of a whole-plan snapshot, each saying what it hides: finished tasks (done or superseded) by title only
 * while the rest stay in full, then every task by title only.
 */
function hiddenDetailForms(details: PlanSnapshot): (() => object)[] {
	const { plan } = details;
	if (!plan) return [];
	const finishedByTitle = () =>
		plan.tasks.map((task) =>
			task.state.status === "done" || task.state.status === "superseded" ? taskTitle(task) : task,
		);
	return [
		() => ({ note: finishedDetailsNote, ...details, plan: { ...plan, tasks: finishedByTitle() } }),
		() => ({ note: taskDetailsNote, ...details, plan: { ...plan, tasks: plan.tasks.map(taskTitle) } }),
	];
}

/** A task reduced to its ID, name, order and status, in the shape of a full task. */
function taskTitle({ spec, state }: Task) {
	return { spec: { id: spec.id, name: spec.name, order: spec.order }, state: { status: state.status } };
}

function bounded(text: string): string {
	const result = truncateHead(text, { maxLines: 160, maxBytes: MAX_PLANNING_OUTPUT_BYTES });
	return (
		result.content + (result.truncated ? "\n[Output truncated; full output is persisted in planning state.]" : "")
	);
}
