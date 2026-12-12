// Keeps a project's context files (AGENTS.md, CLAUDE.md) up to date. Once a run of the main session has used tools,
// at most once a day per project, a background worker on the light-tier model checks the files against the codebase
// and the recent sessions, and corrects or removes what no longer holds. `/dream` starts the same run at any time.
// The context files are the job. The owner
// also lets the worker correct documentation it comes across on the way: README.md files and Markdown files under a
// `docs` directory.
//
// The shape follows Claude Code's background memory pass ("dream"): a time gate, a worker with restricted tools and a
// summary at the end. Two things differ, both decided by the owner. The pass starts early in a run that works in the
// project, so that the worker has the rest of the run to finish and the run gets the corrected file; Claude Code
// starts its pass at the end of a turn. And in `apply` mode it edits the files: Claude Code's dream never edits
// CLAUDE.md and its /doctor skill edits it only after asking, so `shadow` mode, which only reports, matches it.
import { realpathSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { getAgentDir } from "../../config.ts";
import type { ContextFile } from "../../core/context-files-message.ts";
import { type ExtensionAPI, type ExtensionContext, isToolCallEventType } from "../../core/extensions/types.ts";
import { findGitPaths } from "../../core/footer-data-provider.ts";
import { loadProjectContextFiles } from "../../core/resource-loader.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { isPathWithin, pathsEqual } from "../../utils/paths.ts";
import { isWorkerProcess } from "../compact/worker-compaction.ts";
import { createSubagentDispatch, type DispatchResolution, type SubagentDispatch } from "../subagent/dispatch.ts";
import {
	aggregateUsage,
	emptyUsage,
	getFinalOutput,
	runSingleAgent,
	type SingleResult,
	type SubagentDetails,
	type UsageStats,
} from "../subagent/runner.ts";
import { buildUpkeepTask, UPKEEP_SYSTEM_PROMPT } from "./upkeep-prompt.ts";
import { takeUpkeepTurn, takeUpkeepTurnNow, type UpkeepTurn } from "./upkeep-turn.ts";

/** What one upkeep run did, as the session records it. */
export interface UpkeepRecord {
	mode: UpkeepMode;
	/** `provider/id` of the light-tier model that ran it. */
	model: string;
	outcome: "reviewed" | "failed";
	durationMs: number;
	/** The worker's closing summary. */
	report: string;
	/** Each context file the run edited, with the text it had before, so the edit can be undone. */
	changed: { path: string; before: string }[];
	/** Paths of the documentation files the run edited. Their earlier text is not kept; the report quotes what it replaced. */
	docs: string[];
	usage: UsageStats;
	errorMessage?: string;
}

type UpkeepMode = "shadow" | "apply";

/** Session entry type under which every upkeep run is recorded. */
export const CONTEXT_UPKEEP_ENTRY = "context-files-upkeep";

/** Flag of the worker process that runs upkeep. */
export const UPKEEP_WORKER_FLAG = "context-upkeep-worker";

/**
 * Starts upkeep once a run of the main session has used tools or when the user types `/dream`, and in the upkeep
 * worker limits edits to the project's context files and documentation.
 */
export default function contextUpkeepExtension(pi: ExtensionAPI): void {
	pi.registerFlag(UPKEEP_WORKER_FLAG, {
		description: "Internal context files upkeep worker",
		type: "boolean",
		default: false,
	});
	// The worker's tool list leaves out the shell and `write`. This holds `edit` to the files it is there to keep up.
	pi.on("tool_call", (event, ctx) => {
		if (pi.getFlag(UPKEEP_WORKER_FLAG) !== true) return undefined;
		if (!isToolCallEventType("edit", event) && !isToolCallEventType("write", event)) return undefined;
		// Real paths, so that a link inside the project, such as a `docs` link to a folder elsewhere, does not carry an
		// edit outside it. The paths come from the model's tool call: this is the boundary the guard holds.
		const target = realPath(resolveToCwd(event.input.path, ctx.cwd));
		const { root, editable } = projectContextFiles(ctx.cwd);
		const isEditable = editable.some((file) => pathsEqual(realPath(file.path), target));
		if (isEditable || isProjectDoc(target, realPath(root))) return undefined;
		return {
			block: true,
			reason:
				"Upkeep edits only the instruction files of this project that the task lists and its documentation: README.md files and Markdown files under a docs directory.",
		};
	});
	// A subagent worker uses tools too; only the main session starts upkeep.
	if (isWorkerProcess()) return;

	const dispatch = createSubagentDispatch(pi);
	let running: { controller: AbortController; settled: Promise<void> } | undefined;
	// Taking the turn comes before the run is set; a second start in that moment is refused, not run twice.
	let starting = false;
	let closed = false;

	/** Starts an upkeep run in the background, and says whether it started or why not. */
	async function start(ctx: ExtensionContext, mode: UpkeepMode, takeTurn: TakeTurn): Promise<UpkeepStart> {
		if (running || starting) return { kind: "skipped", reason: "running" };
		starting = true;
		let prepared: PreparedRun | { kind: "skipped"; reason: SkipReason };
		try {
			prepared = await prepareRun(ctx, dispatch, takeTurn);
		} finally {
			starting = false;
		}
		if (prepared.kind === "skipped") return prepared;
		// The session ended while the turn was being taken; the next session takes it again.
		if (closed) {
			await prepared.turn.giveBack();
			return { kind: "skipped", reason: "closed" };
		}
		const controller = new AbortController();
		const settled = runPrepared(pi, ctx, prepared, mode, controller.signal)
			.catch((error: unknown) => {
				if (!controller.signal.aborted && ctx.hasUI) ctx.ui.notify(failureNotice(error), "warning");
			})
			.finally(() => {
				running = undefined;
			});
		running = { controller, settled };
		return { kind: "started", model: prepared.route.model };
	}

	// One automatic attempt per run, so the turn file is not read again at every turn.
	let attempted = false;
	pi.on("agent_settled", () => {
		attempted = false;
	});
	// A turn whose tools have returned shows the run is working in the project. Starting then leaves the worker the
	// rest of the run, and comes after the explorers of that turn, which use the light tier too.
	pi.on("turn_end", (event, ctx) => {
		if (attempted || event.toolResults.length === 0) return;
		attempted = true;
		const mode = upkeepMode(pi);
		if (mode === "off") return;
		// Not awaited: the run waits for this handler. Why a run did not start is not news when nobody asked for it.
		start(ctx, mode, takeUpkeepTurn).catch((error: unknown) => {
			if (ctx.hasUI) ctx.ui.notify(failureNotice(error), "warning");
		});
	});
	pi.registerCommand("dream", {
		description: "Check the project's context files against the codebase now, in the background",
		handler: async (_args, ctx) => {
			// Asked for by the user, so it runs whatever the time of the day's run and whether automatic runs are off.
			// The setting still decides whether it may edit.
			const mode = upkeepMode(pi) === "shadow" ? "shadow" : "apply";
			try {
				const result = await start(ctx, mode, takeUpkeepTurnNow);
				ctx.ui.notify(startNotice(result, mode), result.kind === "started" ? "info" : "warning");
			} catch (error) {
				ctx.ui.notify(failureNotice(error), "warning");
			}
		},
	});
	// The worker is a child process and must not outlive the session that started it.
	pi.on("session_shutdown", async () => {
		closed = true;
		running?.controller.abort();
		await running?.settled;
	});
}

/** How a run takes the project's turn: the day's turn for an automatic run, any time for one the user asked for. */
type TakeTurn = (sessionDir: string) => Promise<UpkeepTurn | undefined>;

/** Why an upkeep run did not start. */
type SkipReason =
	| "running"
	| "no-context-file"
	| "unsaved-session"
	| "no-light-model"
	/** The day's run already happened, or another process took the turn at the same moment. */
	| "turn-taken"
	| "closed";

/** What starting an upkeep run came to. */
type UpkeepStart = { kind: "started"; model: string } | { kind: "skipped"; reason: SkipReason };

/** A run whose turn is taken, with what it reviews and the model it runs on. */
interface PreparedRun {
	kind: "ready";
	route: DispatchResolution;
	turn: UpkeepTurn;
	editable: ContextFile[];
	shared: ContextFile[];
	sessionDir: string;
}

/** The `contextFiles.upkeep` setting. Settings files are not validated, so an unset or unknown value means the default. */
function upkeepMode(pi: ExtensionAPI): "off" | UpkeepMode {
	const mode = pi.getSettings().contextFiles?.upkeep;
	return mode === "off" || mode === "shadow" || mode === "apply" ? mode : SETTINGS_DEFAULTS.contextFiles.upkeep;
}

/**
 * Gets a run ready: finds the project's context files and the light-tier model, then takes the turn. Skipped
 * without a context file of this project, a saved session, a light-tier model on the current account, or the turn.
 */
async function prepareRun(
	ctx: ExtensionContext,
	dispatch: SubagentDispatch,
	takeTurn: TakeTurn,
): Promise<PreparedRun | { kind: "skipped"; reason: SkipReason }> {
	const { editable, shared } = projectContextFiles(ctx.cwd);
	if (editable.length === 0) return { kind: "skipped", reason: "no-context-file" };
	// The session directory holds the turn and the transcripts the worker searches; an unsaved session has neither.
	if (ctx.sessionManager.getSessionFile() === undefined) return { kind: "skipped", reason: "unsaved-session" };
	const route = lightRoute(dispatch, ctx);
	if (!route) return { kind: "skipped", reason: "no-light-model" };
	const sessionDir = ctx.sessionManager.getSessionDir();
	const turn = await takeTurn(sessionDir);
	if (!turn) return { kind: "skipped", reason: "turn-taken" };
	return { kind: "ready", route, turn, editable, shared, sessionDir };
}

/** Runs the worker of a prepared run, records what it did and tells the user. */
async function runPrepared(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	run: PreparedRun,
	mode: UpkeepMode,
	signal: AbortSignal,
): Promise<void> {
	const { route, turn, editable, shared, sessionDir } = run;
	const startedAt = Date.now();
	const task = buildUpkeepTask({
		mode,
		editable: editable.map((file) => file.path),
		shared: shared.map((file) => file.path),
		sessionDir,
		sessions: await recentSessions(sessionDir, turn.previousRunAt),
	});
	const result = await runWorker(route, mode, task, ctx, signal);
	// The session is going away: nothing is recorded, and the next attempt takes the turn again.
	if (signal.aborted) return turn.giveBack();
	const failed = result.status !== "completed";
	if (failed) await turn.giveBack();

	const edited = (result.editedFiles ?? []).map((entry) => entry.path);
	const changed = editable.filter((file) => edited.some((path) => pathsEqual(path, file.path)));
	const record: UpkeepRecord = {
		mode,
		model: route.model,
		outcome: failed ? "failed" : "reviewed",
		durationMs: Date.now() - startedAt,
		report: getFinalOutput(result.messages),
		changed: changed.map((file) => ({ path: file.path, before: file.content })),
		// The worker's edits reach context files and documentation only, so the rest of what it edited is documentation.
		docs: edited.filter((path) => !changed.some((file) => pathsEqual(path, file.path))),
		usage: result.usage,
		...(result.errorMessage && { errorMessage: result.errorMessage }),
	};
	pi.appendEntry(CONTEXT_UPKEEP_ENTRY, record);
	if (ctx.hasUI) ctx.ui.notify(notice(record, ctx.cwd), failed ? "warning" : "info");
}

/**
 * The project's root, which is its repository or else `cwd`, and the context files loaded for `cwd`, split into
 * those of this project, which upkeep may edit, and those that also apply to other projects: the agent directory's
 * file and files above the repository.
 */
function projectContextFiles(cwd: string): { root: string; editable: ContextFile[]; shared: ContextFile[] } {
	const agentDir = getAgentDir();
	const root = findGitPaths(cwd)?.repoDir ?? cwd;
	const files = loadProjectContextFiles({ cwd, agentDir });
	const realRoot = realPath(root);
	const realAgentDir = realPath(agentDir);
	// By real path: a file in the repository that links to one elsewhere applies elsewhere too, and stays read-only.
	const isOfProject = (file: ContextFile) => {
		const directory = dirname(realPath(file.path));
		return isPathWithin(realRoot, directory) && !pathsEqual(directory, realAgentDir);
	};
	return { root, editable: files.filter(isOfProject), shared: files.filter((file) => !isOfProject(file)) };
}

/** `path` with every link in it resolved. A path that does not exist yet is resolved as far as it exists. */
function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(realPath(parent), basename(path));
	}
}

/**
 * Whether `path` is a documentation file of the project at `root`: a `README.md`, or a Markdown file under a
 * directory named `docs`. Nothing below a dot-directory or `node_modules` counts: the first hold configuration for
 * agents and tools, such as skills and prompts, the second other projects' files. A changelog at a package's root
 * is a record of the past, not documentation of the code, and is not reached either.
 */
function isProjectDoc(path: string, root: string): boolean {
	if (!isPathWithin(root, path)) return false;
	const directories = relative(root, path).toLowerCase().split(sep).slice(0, -1);
	if (directories.some((directory) => directory.startsWith(".") || directory === "node_modules")) return false;
	const name = basename(path).toLowerCase();
	return name === "readme.md" || (name.endsWith(".md") && directories.includes("docs"));
}

/** The light-tier model of the current account with its effort; undefined when the account serves none. */
function lightRoute(dispatch: SubagentDispatch, ctx: ExtensionContext): DispatchResolution | undefined {
	try {
		const route = dispatch.resolveWithChoice({ tier: "light" }, ctx);
		// Without a light-tier model dispatch falls back to the session's own model, which upkeep does not spend.
		return route.modelChoice.method === "explicit tier" ? route : undefined;
	} catch {
		// Dispatch throws while a pool's serving account is still unknown; the next run tries again.
		return undefined;
	}
}

// Enough for the worker to find what it suspects; a project's first run would otherwise list every session it has.
const maxListedSessions = 20;

/** Names of the session files in `sessionDir` changed since `since`, newest first, at most twenty. */
async function recentSessions(sessionDir: string, since: number): Promise<string[]> {
	const names = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl"));
	const files = await Promise.all(
		names.map(async (name) => ({ name, changedAt: (await stat(join(sessionDir, name))).mtimeMs })),
	);
	return files
		.filter((file) => file.changedAt > since)
		.sort((a, b) => b.changedAt - a.changedAt)
		.slice(0, maxListedSessions)
		.map((file) => file.name);
}

const AGENT_NAME = "context-upkeep";
const READ_TOOLS = ["read", "grep", "find", "ls"];

/** Runs the upkeep worker to its end. A worker that cannot start is a failed run, like one that stops with an error. */
async function runWorker(
	route: DispatchResolution,
	mode: UpkeepMode,
	task: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<SingleResult> {
	const details = (results: SingleResult[]): SubagentDetails => ({
		mode: "single",
		results,
		usage: aggregateUsage(results),
		isError: false,
	});
	try {
		return await runSingleAgent(
			{
				context: { mode: "fresh", sessionId: ctx.sessionManager.getSessionId() },
				model: route.model,
				thinkingLevel: route.thinkingLevel,
				// The files are what the worker reviews; loaded as its own instructions they would direct the review.
				extraArgs: ["--no-context-files", `--${UPKEEP_WORKER_FLAG}`],
			},
			{
				agent: {
					name: AGENT_NAME,
					tools: mode === "apply" ? [...READ_TOOLS, "edit"] : READ_TOOLS,
					systemPrompt: UPKEEP_SYSTEM_PROMPT,
					source: "builtin",
				},
				available: [],
				cwd: ctx.cwd,
			},
			AGENT_NAME,
			task,
			undefined,
			signal,
			undefined,
			details,
		);
	} catch (error) {
		return {
			agent: AGENT_NAME,
			agentSource: "builtin",
			task,
			status: "failed",
			exitCode: null,
			messages: [],
			stderr: "",
			usage: emptyUsage(),
			errorMessage: error instanceof Error ? error.message : String(error),
		};
	}
}

// The notification shows the start of the report; the session entry holds all of it.
const maxNoticeReportChars = 1_500;

/** What the user is told when a run ends: what happened, then the worker's summary. */
function notice(record: UpkeepRecord, cwd: string): string {
	if (record.outcome === "failed")
		return `Context files upkeep failed: ${record.errorMessage ?? "the worker stopped"}`;
	// A context file is named by its file name; a project has many README.md files, so documentation gets its path.
	const edited = [
		...record.changed.map((file) => basename(file.path)),
		...record.docs.map((path) => relative(cwd, path)),
	];
	const headline =
		edited.length > 0
			? `Context files upkeep edited ${edited.join(", ")}.`
			: record.mode === "shadow"
				? "Context files upkeep reviewed the files without editing them (shadow mode)."
				: "Context files upkeep made no edits.";
	const report = record.report.trim();
	return report ? `${headline}\n${report.slice(0, maxNoticeReportChars).toWellFormed()}` : headline;
}

/** What `/dream` tells the user: that the run started, or why it did not. */
function startNotice(result: UpkeepStart, mode: UpkeepMode): string {
	if (result.kind === "started") {
		const edits = mode === "shadow" ? " in shadow mode, so it reports and does not edit" : "";
		return `Dream started on ${result.model}${edits}. It checks the project's context files in the background; its report arrives when it ends.`;
	}
	switch (result.reason) {
		case "running":
			return "Context files upkeep is already running in this session.";
		case "no-context-file":
			return "This project has no context file (AGENTS.md or CLAUDE.md) inside its repository to check.";
		case "unsaved-session":
			return "Context files upkeep needs a saved session, and this one is not saved to disk.";
		case "no-light-model":
			return "The current account has no light-tier model to run context files upkeep on.";
		case "turn-taken":
			return "Another session started context files upkeep for this project at the same moment.";
		case "closed":
			return "The session ended before context files upkeep started.";
	}
}

/** What the user is told when a run could not be started or stopped with an error. */
function failureNotice(error: unknown): string {
	return `Context files upkeep failed: ${error instanceof Error ? error.message : String(error)}`;
}
