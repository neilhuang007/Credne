// Covers context files upkeep: when a run starts it, what the worker is given, what is recorded and told, and which
// files the worker's edits reach.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	RegisteredCommand,
} from "../src/core/extensions/types.ts";
import contextUpkeepExtension, {
	CONTEXT_UPKEEP_ENTRY,
	UPKEEP_WORKER_FLAG,
} from "../src/extensions/context-upkeep/index.ts";
import type * as Runner from "../src/extensions/subagent/runner.ts";
import { emptyUsage, runSingleAgent, type SingleResult } from "../src/extensions/subagent/runner.ts";

vi.mock("../src/extensions/subagent/runner.ts", async (importOriginal) => ({
	...(await importOriginal<typeof Runner>()),
	runSingleAgent: vi.fn(),
}));

const provider = "test-provider";
const rules = "Deploy with ./deploy.sh.\n";

function chatModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://provider.invalid/v1",
		input: ["text"],
		reasoning: true,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.2 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

/** A worker run that ended with `text` as its closing summary. */
function finished(text: string, extra: Partial<SingleResult> = {}): SingleResult {
	const summary = { role: "assistant", content: [{ type: "text", text }] };
	return {
		agent: "context-upkeep",
		agentSource: "builtin",
		task: "",
		status: "completed",
		exitCode: 0,
		// Only the role and the text blocks of the closing message are read.
		messages: [summary as Message],
		stderr: "",
		usage: emptyUsage(),
		...extra,
	};
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** The extension on a fake session in a project with one context file, and one more in the agent directory. */
interface Fixture {
	directory: string;
	projectFile: string;
	sharedFile: string;
	turnFile: string;
	ctx: ExtensionContext;
	settings: { contextFiles?: { upkeep?: unknown } };
	flags: Map<string, boolean>;
	/** The chat models of the current account; a test may empty the list. */
	models: Model<Api>[];
	appendEntry: Mock;
	notify: Mock;
	emit(event: string, payload?: unknown): Promise<unknown[]>;
	/** Runs a slash command the extension registered, as typing it would. */
	command(name: string): Promise<void>;
}

function createFixture(): Fixture {
	const directory = mkdtempSync(join(tmpdir(), "pi-context-upkeep-"));
	const project = join(directory, "project");
	const agentDir = join(directory, "agent");
	const sessionDir = join(directory, "sessions");
	// The project is its own repository, so the files above it count as shared.
	for (const dir of [join(project, ".git"), agentDir, sessionDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
	writeFileSync(join(project, "AGENTS.md"), rules);
	writeFileSync(join(agentDir, "AGENTS.md"), "Write short answers.\n");
	writeFileSync(join(sessionDir, "one.jsonl"), "");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_SUBAGENT_WORKER_ID", "");

	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
	const flags = new Map<string, boolean>();
	const settings: Fixture["settings"] = {};
	const models = ["parent", "claude-haiku-5-5", "claude-opus-5-5"].map(chatModel);
	const appendEntry = vi.fn();
	const notify = vi.fn();
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) =>
			commands.set(name, options),
		registerFlag: vi.fn(),
		getFlag: (name: string) => flags.get(name),
		getThinkingLevel: () => "off",
		getSettings: () => settings,
		appendEntry,
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: project,
		hasUI: true,
		ui: { notify },
		model: models[0],
		thinkingLevel: "low",
		sessionManager: {
			getSessionFile: () => join(sessionDir, "one.jsonl"),
			getSessionDir: () => sessionDir,
			getSessionId: () => "session-1",
		},
		modelRegistry: {
			getAvailable: () => models,
			getAll: () => models,
			find: (owner: string, id: string) => models.find((model) => model.provider === owner && model.id === id),
		},
	} as unknown as ExtensionContext;
	contextUpkeepExtension(pi);
	return {
		directory,
		projectFile: join(project, "AGENTS.md"),
		sharedFile: join(agentDir, "AGENTS.md"),
		turnFile: join(sessionDir, ".context-upkeep-turn"),
		ctx,
		settings,
		flags,
		models,
		appendEntry,
		notify,
		emit: (event, payload = {}) => Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, ctx))),
		// The command reads only what every extension context has.
		command: (name) => commands.get(name)!.handler("", ctx as ExtensionCommandContext),
	};
}

describe("context files upkeep", () => {
	let fixture: Fixture;
	const run = vi.mocked(runSingleAgent);

	// The end of a turn whose tools have returned; only the number of results is read.
	const turnWithTools = { toolResults: [{}] };

	/** Long enough for an upkeep run to have started, had there been one. */
	const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

	/** Ends a turn that used tools and waits for the upkeep run this started to be recorded. */
	async function useToolsAndSettle(): Promise<void> {
		await fixture.emit("turn_end", turnWithTools);
		await vi.waitFor(() => expect(fixture.appendEntry).toHaveBeenCalled());
	}

	/** Ends a turn that used tools and checks that no upkeep run started. */
	async function useToolsWithoutRun(): Promise<void> {
		await fixture.emit("turn_end", turnWithTools);
		await settle();
		expect(run).not.toHaveBeenCalled();
	}

	beforeEach(() => {
		fixture = createFixture();
		run.mockReset();
		run.mockResolvedValue(finished("Nothing changed."));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(fixture.directory, { recursive: true, force: true });
	});

	it("waits for a turn that used tools, and tries once per run", async () => {
		await fixture.emit("turn_end", { toolResults: [] });
		await settle();
		expect(run).not.toHaveBeenCalled();

		// This run's attempt finds no light-tier model; a later turn of the same run does not try again.
		const others = fixture.models.splice(1);
		await useToolsWithoutRun();
		fixture.models.push(...others);
		await useToolsWithoutRun();

		await fixture.emit("agent_settled");
		await useToolsAndSettle();
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("runs the light-tier worker on the project's files, records the run and tells the user", async () => {
		run.mockImplementation(async () => {
			writeFileSync(fixture.projectFile, "Deploy with npm run deploy.\n");
			return finished("Replaced `./deploy.sh`, which no longer exists.", {
				editedFiles: [{ path: fixture.projectFile, ranges: ["1"] }],
			});
		});
		await useToolsAndSettle();

		const [defaults, resolved, , task] = run.mock.calls[0];
		expect(defaults).toMatchObject({
			context: { mode: "fresh", sessionId: "session-1" },
			model: `${provider}/claude-haiku-5-5`,
			extraArgs: ["--no-context-files", `--${UPKEEP_WORKER_FLAG}`],
		});
		expect(resolved.agent?.tools).toEqual(["read", "grep", "find", "ls", "edit"]);
		expect(task).toContain(`Instruction files of this project:\n- ${fixture.projectFile}`);
		expect(task).toContain(`(read only, do not edit):\n- ${fixture.sharedFile}`);
		expect(task).toContain("Recent sessions, newest first (1):\n- one.jsonl");
		expect(fixture.appendEntry).toHaveBeenCalledWith(CONTEXT_UPKEEP_ENTRY, {
			mode: "apply",
			model: `${provider}/claude-haiku-5-5`,
			outcome: "reviewed",
			durationMs: expect.any(Number),
			report: "Replaced `./deploy.sh`, which no longer exists.",
			changed: [{ path: fixture.projectFile, before: rules }],
			docs: [],
			usage: emptyUsage(),
		});
		expect(fixture.notify).toHaveBeenCalledWith(
			"Context files upkeep edited AGENTS.md.\nReplaced `./deploy.sh`, which no longer exists.",
			"info",
		);
	});

	it("records and names the documentation files the worker edited", async () => {
		const guide = join(fixture.ctx.cwd, "docs", "deploy.md");
		run.mockResolvedValue(
			finished("Corrected the deploy command.", {
				editedFiles: [
					{ path: fixture.projectFile, ranges: ["1"] },
					{ path: guide, ranges: ["4"] },
				],
			}),
		);
		await useToolsAndSettle();

		expect(fixture.appendEntry.mock.calls[0][1]).toMatchObject({
			changed: [{ path: fixture.projectFile, before: rules }],
			docs: [guide],
		});
		expect(fixture.notify.mock.calls[0][0]).toMatch(
			`Context files upkeep edited AGENTS.md, ${join("docs", "deploy.md")}.\n`,
		);
	});

	it("gives the worker no edit tool in shadow mode", async () => {
		fixture.settings.contextFiles = { upkeep: "shadow" };
		await useToolsAndSettle();

		const [, resolved, , task] = run.mock.calls[0];
		expect(resolved.agent?.tools).toEqual(["read", "grep", "find", "ls"]);
		expect(task).toContain("Do NOT edit the instruction files or documentation during this run");
		expect(fixture.appendEntry.mock.calls[0][1]).toMatchObject({ mode: "shadow", changed: [], docs: [] });
		expect(fixture.notify.mock.calls[0][0]).toMatch(/^Context files upkeep reviewed the files without editing them/);
	});

	it("runs once a day per project, whatever the number of runs", async () => {
		await useToolsAndSettle();
		await fixture.emit("agent_settled");
		await fixture.emit("turn_end", turnWithTools);
		await settle();
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("does not run when turned off", async () => {
		fixture.settings.contextFiles = { upkeep: "off" };
		await useToolsWithoutRun();
	});

	it("does not run without a light-tier model on the account, and leaves the turn for later", async () => {
		fixture.models.splice(1);
		await useToolsWithoutRun();
		expect(existsSync(fixture.turnFile)).toBe(false);
	});

	it("does not run without a context file of the project", async () => {
		rmSync(fixture.projectFile);
		await useToolsWithoutRun();
	});

	it("records a failed run and gives the turn back", async () => {
		run.mockResolvedValue(finished("", { status: "failed", errorMessage: "HTTP 500" }));
		await useToolsAndSettle();

		expect(fixture.appendEntry.mock.calls[0][1]).toMatchObject({ outcome: "failed", errorMessage: "HTTP 500" });
		expect(fixture.notify).toHaveBeenCalledWith("Context files upkeep failed: HTTP 500", "warning");
		expect(existsSync(fixture.turnFile)).toBe(false);
	});

	it("stops the worker when the session ends, records nothing and gives the turn back", async () => {
		run.mockImplementation(
			(_defaults, _resolved, _name, _task, _step, signal) =>
				new Promise((resolve) =>
					signal?.addEventListener("abort", () => resolve(finished("", { status: "aborted" })), { once: true }),
				),
		);
		await fixture.emit("turn_end", turnWithTools);
		await vi.waitFor(() => expect(run).toHaveBeenCalled());
		await fixture.emit("session_shutdown");

		expect(fixture.appendEntry).not.toHaveBeenCalled();
		expect(fixture.notify).not.toHaveBeenCalled();
		expect(existsSync(fixture.turnFile)).toBe(false);
	});

	it("/dream runs now even after the day's run, says so, and counts as the day's run", async () => {
		await useToolsAndSettle();
		await fixture.command("dream");

		expect(fixture.notify).toHaveBeenCalledWith(
			`Dream started on ${provider}/claude-haiku-5-5. It checks the project's context files in the background; its report arrives when it ends.`,
			"info",
		);
		await vi.waitFor(() => expect(fixture.appendEntry).toHaveBeenCalledTimes(2));
		expect(run).toHaveBeenCalledTimes(2);

		await fixture.emit("agent_settled");
		await fixture.emit("turn_end", turnWithTools);
		await settle();
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("/dream runs with edits when automatic runs are off, and without them in shadow mode", async () => {
		fixture.settings.contextFiles = { upkeep: "off" };
		await fixture.command("dream");
		await vi.waitFor(() => expect(fixture.appendEntry).toHaveBeenCalledTimes(1));
		expect(run.mock.calls[0][1].agent?.tools).toContain("edit");

		fixture.settings.contextFiles = { upkeep: "shadow" };
		await fixture.command("dream");
		await vi.waitFor(() => expect(fixture.appendEntry).toHaveBeenCalledTimes(2));
		expect(run.mock.calls[1][1].agent?.tools).not.toContain("edit");
		expect(fixture.notify).toHaveBeenCalledWith(expect.stringMatching(/in shadow mode, so it reports/), "info");
	});

	it("/dream says why it did not start", async () => {
		const others = fixture.models.splice(1);
		await fixture.command("dream");
		expect(fixture.notify).toHaveBeenLastCalledWith(
			"The current account has no light-tier model to run context files upkeep on.",
			"warning",
		);

		fixture.models.push(...others);
		run.mockImplementation(
			(_defaults, _resolved, _name, _task, _step, signal) =>
				new Promise((resolve) =>
					signal?.addEventListener("abort", () => resolve(finished("", { status: "aborted" })), { once: true }),
				),
		);
		await fixture.command("dream");
		await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
		await fixture.command("dream");
		expect(fixture.notify).toHaveBeenLastCalledWith(
			"Context files upkeep is already running in this session.",
			"warning",
		);
		await fixture.emit("session_shutdown");
		expect(run).toHaveBeenCalledTimes(1);

		rmSync(fixture.projectFile);
		await fixture.command("dream");
		expect(fixture.notify).toHaveBeenLastCalledWith(
			"This project has no context file (AGENTS.md or CLAUDE.md) inside its repository to check.",
			"warning",
		);
	});

	it("lets the upkeep worker edit the project's context files and documentation, and nothing else", async () => {
		const edit = async (path: string) =>
			(
				await fixture.emit("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "1", input: { path } })
			)[0];

		// An ordinary session is not limited.
		expect(await edit("src/index.ts")).toBeUndefined();

		fixture.flags.set(UPKEEP_WORKER_FLAG, true);
		expect(await edit("AGENTS.md")).toBeUndefined();
		expect(await edit(fixture.projectFile)).toBeUndefined();
		expect(await edit("src/index.ts")).toMatchObject({ block: true });
		expect(await edit(fixture.sharedFile)).toMatchObject({ block: true });

		// Documentation: README.md files and Markdown files under a docs directory.
		for (const doc of ["README.md", "docs/deploy.md", "packages/app/README.md", "packages/app/docs/api/usage.md"]) {
			expect(await edit(doc), doc).toBeUndefined();
		}
		for (const other of [
			"CHANGELOG.md",
			"notes.md",
			"docs/schema.json",
			".pi/skills/docs/deploy.md",
			"node_modules/pkg/README.md",
			join(fixture.directory, "README.md"),
		]) {
			expect(await edit(other), other).toMatchObject({ block: true });
		}
	});

	it("does not let a link inside the project carry the upkeep worker's edits outside it", async () => {
		const outside = join(fixture.directory, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "notes.md"), "Elsewhere.\n");
		writeFileSync(join(outside, "AGENTS.md"), "Shared rules.\n");
		// A junction needs no rights on Windows; elsewhere the type is ignored and this is a plain link.
		symlinkSync(outside, join(fixture.ctx.cwd, "docs"), "junction");
		fixture.flags.set(UPKEEP_WORKER_FLAG, true);
		const edit = async (path: string) =>
			(
				await fixture.emit("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "1", input: { path } })
			)[0];

		expect(await edit("docs/notes.md")).toMatchObject({ block: true });
		expect(await edit("docs/AGENTS.md")).toMatchObject({ block: true });
		expect(await edit("AGENTS.md")).toBeUndefined();
	});
});
