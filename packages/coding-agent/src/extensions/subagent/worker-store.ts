import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { getAgentDir } from "../../config.ts";
import { WORKER_FILE_CHANGE_ENTRY } from "../../core/compaction/transcript-cleaner.ts";
import type { ReadonlySessionManager, SessionEntry } from "../../core/session-manager.ts";
import { SUBAGENT_USAGE_ENTRY, subagentUsageSnapshotSchema } from "../../core/session-usage.ts";
import type { UsageTotals } from "../../core/usage-totals.ts";
import { canonicalizePath, getPathComparisonKey } from "../../utils/paths.ts";
import { reasoningEffortSchema } from "./dispatch.ts";
import {
	addRunUsage,
	type DispatchDefaults,
	emptyUsage,
	type ResolvedAgent,
	type SingleResult,
	workerFilePaths,
} from "./runner.ts";

export const WORKER_STATE_ENTRY = "subagent-worker-state";
export { WORKER_FILE_CHANGE_ENTRY };

const workerIdSchema = Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" });
const workerStateSchema = Type.Object({
	id: workerIdSchema,
	parent: Type.String(),
	name: Type.String(),
	task: Type.String(),
	status: Type.Union([
		Type.Literal("interrupted"),
		Type.Literal("cancelled"),
		Type.Literal("completed"),
		Type.Literal("failed"),
	]),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(reasoningEffortSchema),
	requestedThinkingLevel: Type.Optional(reasoningEffortSchema),
	planned: Type.Boolean(),
	inbox: Type.Array(Type.String()),
	elapsedMs: Type.Number(),
});

export type WorkerState = Static<typeof workerStateSchema>;

const launchSchema = Type.Object({
	cwd: Type.String(),
	inheritedContext: Type.Boolean(),
	extraArgs: Type.Optional(Type.Array(Type.String())),
	agent: Type.Object({
		name: Type.String(),
		source: Type.Union([Type.Literal("builtin"), Type.Literal("user"), Type.Literal("project")]),
		model: Type.Optional(Type.String()),
		tools: Type.Optional(Type.Array(Type.String())),
		compact: Type.Optional(Type.String()),
	}),
});

export function workerStoreForSession(sessionFile: string): string {
	let path: string;
	try {
		path = realpathSync(sessionFile);
	} catch {
		// SessionManager creates the directory before its first message creates the file.
		path = join(canonicalizePath(dirname(sessionFile)), basename(sessionFile));
	}
	const key = getPathComparisonKey(path);
	return join(getAgentDir(), "subagents", createHash("sha256").update(key).digest("hex"));
}

export function saveWorkerLaunch(directory: string, defaults: DispatchDefaults, resolved: ResolvedAgent): void {
	const { name, source, model, tools, compact } = resolved.agent!;
	const launch: Static<typeof launchSchema> = {
		cwd: resolved.cwd,
		inheritedContext: defaults.context.mode !== "fresh",
		extraArgs: defaults.extraArgs,
		agent: { name, source, model, tools, compact },
	};
	writeFileSync(join(directory, "launch.json"), JSON.stringify(launch), { mode: 0o600, flag: "wx" });
}

export function readWorkerLaunch(directory: string): Static<typeof launchSchema> {
	const raw = readFileSync(join(directory, "launch.json"), "utf8");
	const launch: unknown = JSON.parse(raw);
	if (!Value.Check(launchSchema, launch)) throw new Error(`Invalid worker configuration: ${directory}`);
	const { sessionPath, promptPath, conversationPath, compressedConversationPath } = workerFilePaths(directory);
	requireWorkerFile(sessionPath);
	requireWorkerFile(promptPath);
	if (launch.inheritedContext) requireWorkerFile(conversationPath, compressedConversationPath);
	return launch;
}

function requireWorkerFile(file: string, fallback?: string): void {
	let stats = statSync(file, { throwIfNoEntry: false });
	if (!stats && fallback) {
		stats = statSync(fallback, { throwIfNoEntry: false });
		if (stats) file = fallback;
	}
	if (!stats) throw new Error(`Missing private worker file: ${file}`);
	if (!stats.isFile() || stats.size === 0)
		throw new Error(`Private worker file must be a nonempty regular file: ${file}`);
}

/** A worker's checked roster data and its on-demand parent-side transcript. */
export class RestoredWorker {
	state: WorkerState;
	/** Only a marker from this parent can authorize opening private worker storage. */
	hasState: boolean;
	usage?: UsageTotals;
	readonly settledUsage = emptyUsage();
	latestRun?: Pick<SingleResult, "model" | "usage">;
	latestContextTokens?: number;
	readonly changedFiles = new Set<string>();
	readonly #runCandidates: unknown[] = [];
	#runs?: SingleResult[];

	constructor(state: WorkerState, hasState: boolean) {
		this.state = state;
		this.hasState = hasState;
	}

	/** Collects usage independently of whether the saved display transcript is intact. */
	collectRun(value: unknown): void {
		if (!Value.Check(runMetadataSchema, value)) return;
		addRunUsage(this.settledUsage, value.usage);
		this.latestRun = { model: value.model, usage: value.usage };
		if (value.usage.contextTokens > 0) this.latestContextTokens = value.usage.contextTokens;
		this.#runCandidates.push(value);
	}

	/** Checks display fields only when this worker's history is requested. */
	get runs(): SingleResult[] {
		if (!this.#runs) {
			this.#runs = [];
			for (const value of this.#runCandidates) {
				// Tool arguments and provider payloads are intentionally opaque to the display schema.
				if (Value.Check(runSchema, value)) this.#runs.push(value as SingleResult);
			}
			this.#runCandidates.length = 0;
		}
		return this.#runs;
	}
}

/** Checks for whole-file roster records without decoding run transcripts. */
export function hasWorkerRecords(manager: ReadonlySessionManager): boolean {
	const parent = manager.getSessionId();
	const { read, allowHistorical } = readLocalEntries(manager);
	for (let entry = read(); entry; entry = read()) {
		if (entry.type === "custom" && entry.customType === WORKER_STATE_ENTRY) {
			if (Value.Check(workerStateSchema, entry.data) && entry.data.parent === parent) return true;
			continue;
		}
		if (!allowHistorical) continue;
		if (
			entry.type === "custom" &&
			entry.customType === SUBAGENT_USAGE_ENTRY &&
			Value.Check(subagentUsageSnapshotSchema, entry.data) &&
			Value.Check(workerIdSchema, entry.data.workerId)
		)
			return true;
		if (entry.type === "custom" && entry.customType === WORKER_FILE_CHANGE_ENTRY && isFileChange(entry.data))
			return true;
		if (
			entry.type === "custom_message" &&
			(entry.customType === "subagent-result" || entry.customType === "planning-result") &&
			Value.Check(noticeSchema, entry.details)
		)
			return true;
		if (entry.type !== "message" || entry.message?.role !== "toolResult") continue;
		const { toolName, details } = entry.message;
		if (
			toolName === "subagent" &&
			Value.Check(dispatchDetailsSchema, details) &&
			(details.jobIds?.some((id) => Value.Check(workerIdSchema, id)) ||
				details.results?.some((result) => Value.Check(resultIdentitySchema, result) && result.workerId))
		)
			return true;
		if (
			(toolName === "assign_tasks" || toolName === "assign_task") &&
			Value.Check(assignmentDetailsSchema, details) &&
			(Value.Check(assignmentWorkerSchema, details.assignment) ||
				(Value.Check(assignmentWorkersSchema, details.assignment) &&
					details.assignment.workers.some(isAssignmentWorker)) ||
				details.workers?.some(isAssignmentWorker) ||
				details.results?.some(isAssignmentWorker))
		)
			return true;
	}
	return false;
}

/** Reconstructs the roster in first-record order, across every branch of the same parent session. */
export function readWorkerStates(manager: ReadonlySessionManager): Map<string, RestoredWorker> {
	const parent = manager.getSessionId();
	const { read, allowHistorical } = readLocalEntries(manager);
	const workers = new Map<string, RestoredWorker>();
	const workerFor = (id: string) => {
		const existing = workers.get(id);
		// Older forks cannot distinguish local history from copied records. Require an owned state marker for new IDs.
		if (existing || !allowHistorical) return existing;
		const worker = new RestoredWorker(
			{ id, parent, name: "worker", task: "", status: "interrupted", planned: false, inbox: [], elapsedMs: 0 },
			false,
		);
		workers.set(id, worker);
		return worker;
	};
	for (let entry = read(); entry; entry = read()) {
		if (!allowHistorical && !workers.size && !(entry.type === "custom" && entry.customType === WORKER_STATE_ENTRY))
			continue;
		if (entry.type === "custom") {
			if (
				entry.customType === WORKER_STATE_ENTRY &&
				Value.Check(workerStateSchema, entry.data) &&
				entry.data.parent === parent
			) {
				const worker = workers.get(entry.data.id);
				if (worker) {
					worker.state = entry.data;
					worker.hasState = true;
				} else workers.set(entry.data.id, new RestoredWorker(entry.data, true));
			} else if (
				entry.customType === SUBAGENT_USAGE_ENTRY &&
				Value.Check(subagentUsageSnapshotSchema, entry.data) &&
				Value.Check(workerIdSchema, entry.data.workerId)
			) {
				const worker = workerFor(entry.data.workerId);
				if (worker) worker.usage = entry.data.usage;
			} else if (entry.customType === WORKER_FILE_CHANGE_ENTRY && isFileChange(entry.data)) {
				workerFor(entry.data.workerId)?.changedFiles.add(entry.data.path);
			}
		} else if (
			entry.type === "custom_message" &&
			(entry.customType === "subagent-result" || entry.customType === "planning-result") &&
			Value.Check(noticeSchema, entry.details)
		) {
			const worker = workerFor(entry.details.workerId);
			if (!worker) continue;
			if (!worker.hasState && entry.customType === "planning-result") worker.state.planned = true;
			collectWorkerResult(entry.details.result, workerFor, entry.details.workerId);
		} else if (entry.type === "message" && entry.message?.role === "toolResult") {
			const { toolName, details } = entry.message;
			if (toolName === "subagent" && Value.Check(dispatchDetailsSchema, details)) {
				collectDispatch(entry, details, workerFor, manager);
			} else if (
				(toolName === "assign_tasks" || toolName === "assign_task") &&
				Value.Check(assignmentDetailsSchema, details)
			) {
				collectAssignment(details, workerFor);
			}
		}
	}
	return workers;
}

function readLocalEntries(manager: ReadonlySessionManager) {
	const inherited = manager.getInheritedEntryCount();
	const read = manager.createEntryReader();
	for (let i = 0; i < (inherited ?? 0); i++) read();
	return { read, allowHistorical: inherited !== undefined };
}

const resultStatusSchema = Type.Union([Type.Literal("completed"), Type.Literal("failed"), Type.Literal("aborted")]);
const fileChangeSchema = Type.Object({ workerId: workerIdSchema, path: Type.String({ minLength: 1 }) });
const noticeSchema = Type.Object({ workerId: workerIdSchema, result: Type.Optional(Type.Unknown()) });

function isFileChange(data: unknown): data is Static<typeof fileChangeSchema> {
	return Value.Check(fileChangeSchema, data) && isAbsolute(data.path) && !data.path.includes("\0");
}
const dispatchDetailsSchema = Type.Object({
	mode: Type.Union([Type.Literal("single"), Type.Literal("parallel"), Type.Literal("chain")]),
	jobIds: Type.Optional(Type.Array(Type.Unknown())),
	results: Type.Optional(Type.Array(Type.Unknown())),
	configurations: Type.Optional(Type.Array(Type.Unknown())),
	modelChoices: Type.Optional(Type.Array(Type.Unknown())),
});
const configurationSchema = Type.Object({
	jobId: workerIdSchema,
	model: Type.Optional(Type.String()),
	reasoningEffort: Type.Optional(reasoningEffortSchema),
});
const modelChoiceSchema = Type.Object({ modelId: Type.String(), effort: reasoningEffortSchema });
const callItemSchema = Type.Object({
	agent: Type.String(),
	task: Type.String(),
	model: Type.Optional(Type.String()),
	reasoningEffort: Type.Optional(reasoningEffortSchema),
});
const taskArgumentsSchema = Type.Object({
	tasks: Type.Optional(Type.Array(Type.Unknown())),
	chain: Type.Optional(Type.Array(Type.Unknown())),
});
const assignmentDetailsSchema = Type.Object({
	assignment: Type.Optional(Type.Unknown()),
	workers: Type.Optional(Type.Array(Type.Unknown())),
	results: Type.Optional(Type.Array(Type.Unknown())),
	plan: Type.Optional(Type.Object({ tasks: Type.Array(Type.Unknown()) })),
});
const assignmentWorkersSchema = Type.Object({ workers: Type.Array(Type.Unknown()) });
const assignmentWorkerSchema = Type.Object({
	workerId: workerIdSchema,
	taskId: Type.String(),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(reasoningEffortSchema),
	status: Type.Optional(Type.Union([resultStatusSchema, Type.Literal("queued")])),
});
const planTaskSchema = Type.Object({
	spec: Type.Object({ id: Type.String(), name: Type.String(), description: Type.String() }),
});

type WorkerLookup = (id: string) => RestoredWorker | undefined;

function collectDispatch(
	entry: SessionEntry,
	details: Static<typeof dispatchDetailsSchema>,
	workerFor: WorkerLookup,
	manager: ReadonlySessionManager,
): void {
	let configurations: Map<string, Static<typeof configurationSchema>> | undefined;
	let args: unknown;
	for (const [index, id] of (details.jobIds ?? []).entries()) {
		if (!Value.Check(workerIdSchema, id)) continue;
		const worker = workerFor(id);
		if (!worker || worker.hasState) continue;
		if (!configurations) {
			args = dispatchArguments(entry, manager);
			configurations = new Map();
			for (const value of details.configurations ?? []) {
				if (Value.Check(configurationSchema, value)) configurations.set(value.jobId, value);
			}
		}
		const config = configurations.get(id);
		const choice = details.modelChoices?.[index];
		const item =
			details.mode === "single"
				? args
				: Value.Check(taskArgumentsSchema, args)
					? (details.mode === "chain" ? args.chain : args.tasks)?.[index]
					: undefined;
		if (Value.Check(callItemSchema, item)) {
			worker.state.name = item.agent;
			worker.state.task = item.task;
			worker.state.model ??= item.model;
			worker.state.thinkingLevel ??= item.reasoningEffort;
		}
		if (Value.Check(modelChoiceSchema, choice)) {
			worker.state.model = choice.modelId;
			worker.state.thinkingLevel = choice.effort;
		}
		if (config) {
			worker.state.model = config.model ?? worker.state.model;
			worker.state.thinkingLevel = config.reasoningEffort ?? worker.state.thinkingLevel;
		}
	}
	for (const [index, result] of (details.results ?? []).entries()) {
		const worker = collectWorkerResult(result, workerFor);
		const choice = details.modelChoices?.[index];
		if (worker && !worker.hasState && Value.Check(modelChoiceSchema, choice)) {
			worker.state.model ??= choice.modelId;
			worker.state.thinkingLevel = choice.effort;
		}
	}
}

function dispatchArguments(entry: SessionEntry, manager: ReadonlySessionManager): unknown {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return;
	const callId = entry.message.toolCallId;
	const visited = new Set<string>();
	for (let id = entry.parentId; id && !visited.has(id); ) {
		visited.add(id);
		const parent = manager.getEntry(id);
		if (!parent) return;
		if (parent.type === "message" && parent.message?.role === "assistant") {
			// Ancestors are parsed from disk without checking chat message shape.
			if (!Array.isArray(parent.message.content)) return;
			for (const part of parent.message.content) {
				if (part?.type === "toolCall" && part.name === "subagent" && part.id === callId) return part.arguments;
			}
			return;
		}
		if (parent.type === "message" && parent.message?.role === "user") return;
		id = parent.parentId;
	}
}

function isAssignmentWorker(value: unknown): value is Static<typeof assignmentWorkerSchema> {
	return Value.Check(assignmentWorkerSchema, value);
}

function collectAssignment(details: Static<typeof assignmentDetailsSchema>, workerFor: WorkerLookup): void {
	const { assignment, plan } = details;
	const record = (value: unknown) => {
		if (!isAssignmentWorker(value)) return;
		const worker = workerFor(value.workerId);
		if (!worker || worker.hasState) return;
		const task = plan?.tasks.find((item) => Value.Check(planTaskSchema, item) && item.spec.id === value.taskId);
		worker.state.planned = true;
		worker.state.task ||= Value.Check(planTaskSchema, task) ? task.spec.description || task.spec.name : value.taskId;
		worker.state.model = value.model ?? worker.state.model;
		worker.state.thinkingLevel = value.thinkingLevel ?? worker.state.thinkingLevel;
		if (value.status) worker.state.status = value.status === "queued" ? "interrupted" : restoredStatus(value.status);
	};
	if (Value.Check(assignmentWorkersSchema, assignment)) for (const worker of assignment.workers) record(worker);
	else record(assignment);
	for (const worker of details.workers ?? []) record(worker);
	for (const result of details.results ?? []) record(result);
}

function restoredStatus(status: Static<typeof resultStatusSchema>): WorkerState["status"] {
	return status === "aborted" ? "interrupted" : status;
}

const textSchema = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const imageSchema = Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() });
const userContentSchema = Type.Array(Type.Union([textSchema, imageSchema]));
const { cost, ...tokenTotals } = subagentUsageSnapshotSchema.properties.usage.properties;
const messageUsageSchema = Type.Object({
	...tokenTotals,
	totalTokens: Type.Number(),
	cost: Type.Object({ ...tokenTotals, total: cost }),
});
const assistantSchema = Type.Object({
	role: Type.Literal("assistant"),
	content: Type.Array(
		Type.Union([
			textSchema,
			Type.Object({ type: Type.Literal("thinking"), thinking: Type.String() }),
			Type.Object({
				type: Type.Literal("toolCall"),
				id: Type.String(),
				name: Type.String(),
				arguments: Type.Object({}),
			}),
		]),
	),
	api: Type.String(),
	provider: Type.String(),
	model: Type.String(),
	usage: messageUsageSchema,
	stopReason: Type.String(),
	errorMessage: Type.Optional(Type.String()),
	timestamp: Type.Number(),
});
const resultIdentitySchema = Type.Object({
	workerId: Type.Optional(workerIdSchema),
	agent: Type.String(),
	task: Type.String(),
	status: resultStatusSchema,
	model: Type.Optional(Type.String()),
});
const runMetadataSchema = Type.Object({
	...resultIdentitySchema.properties,
	agentSource: Type.Union([
		Type.Literal("builtin"),
		Type.Literal("user"),
		Type.Literal("project"),
		Type.Literal("unknown"),
	]),
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	stderr: Type.String(),
	usage: Type.Object({
		...tokenTotals,
		cost,
		cacheHitRate: Type.Number(),
		firstCacheHitRate: Type.Optional(Type.Number()),
		contextTokens: Type.Number(),
		turns: Type.Number(),
	}),
	stopReason: Type.Optional(Type.String()),
	errorMessage: Type.Optional(Type.String()),
	terminationSignal: Type.Optional(Type.String()),
	step: Type.Optional(Type.Number()),
});
const runSchema = Type.Object({
	...runMetadataSchema.properties,
	messages: Type.Array(
		Type.Union([
			Type.Object({
				role: Type.Literal("user"),
				content: Type.Union([Type.String(), userContentSchema]),
				timestamp: Type.Number(),
			}),
			assistantSchema,
			Type.Object({
				role: Type.Literal("toolResult"),
				toolCallId: Type.String(),
				toolName: Type.String(),
				content: userContentSchema,
				usage: Type.Optional(messageUsageSchema),
				isError: Type.Boolean(),
				timestamp: Type.Number(),
				durationMs: Type.Optional(Type.Number()),
			}),
		]),
	),
	streamingMessage: Type.Optional(assistantSchema),
	pendingSteering: Type.Optional(Type.Array(Type.String())),
	editedFiles: Type.Optional(Type.Array(Type.Object({ path: Type.String(), ranges: Type.Array(Type.String()) }))),
});

function collectWorkerResult(value: unknown, workerFor: WorkerLookup, declaredId?: string): RestoredWorker | undefined {
	// Read identity first so bad transcript data does not hide a recorded worker.
	if (!Value.Check(resultIdentitySchema, value)) return;
	if (declaredId && value.workerId && declaredId !== value.workerId) return;
	const id = declaredId ?? value.workerId;
	const worker = id ? workerFor(id) : undefined;
	if (!worker) return;
	if (!worker.hasState) {
		worker.state.name = value.agent;
		worker.state.task = value.task;
		worker.state.status = restoredStatus(value.status);
		worker.state.model = value.model ?? worker.state.model;
	}
	worker.collectRun(value);
	return worker;
}
