// Verifies saved diff baselines, durable git references, and global diff panel preferences.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_FILE_CHANGE_ENTRY } from "../src/core/compaction/transcript-cleaner.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { loadChanges, loadFileDiff } from "../src/modes/interactive/components/git-changes.ts";
import type { GitOutput, GitRunner } from "../src/modes/interactive/components/git-runner.ts";
import { emptyTreeId } from "../src/modes/interactive/components/session-baseline.ts";
import { loadSessionBaseline, SessionEditHistory } from "../src/modes/interactive/side-panel-persistence.ts";

const directories: string[] = [];
const baselineId = "a".repeat(40);
const headId = "b".repeat(40);

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function directory(): string {
	const path = mkdtempSync(join(tmpdir(), "pi-side-panel-persistence-"));
	directories.push(path);
	return path;
}

function fakeRepository(): string {
	const root = directory();
	mkdirSync(join(root, ".git"));
	writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
	return root;
}

function ok(stdout = ""): GitOutput {
	return { status: "ok", stdout, isTruncated: false };
}

function runner() {
	return vi.fn<GitRunner>(async (args) => {
		if (args[0] === "stash") return ok(`${baselineId}\n`);
		if (args[0] === "rev-parse") return ok(`${headId}\n`);
		if (args[0] === "ls-files") return ok("scratch.txt\0notes.md\0");
		return ok();
	});
}

function addConversation(session: SessionManager): void {
	session.appendMessage({ role: "user", content: "Make an edit", timestamp: Date.now() });
}

describe("saved session diff baselines", () => {
	it("serializes untracked paths and restores a saved session without capturing the current working tree", async () => {
		const root = fakeRepository();
		const session = SessionManager.create(root, directory());
		addConversation(session);
		const run = runner();
		const baseline = await loadSessionBaseline(session, () => true, run);
		expect(baseline).toMatchObject({ base: baselineId, untracked: new Set(["scratch.txt", "notes.md"]) });
		const saved = readFileSync(session.getSessionFile()!, "utf8");
		expect(saved).toContain('"untracked":["scratch.txt","notes.md"]');
		expect(run.mock.calls.find(([args]) => args[0] === "update-ref")?.[0]).toEqual([
			"update-ref",
			expect.stringMatching(/^refs\/credne\/session-baselines\/[a-f0-9]{64}$/),
			baselineId,
		]);

		run.mockClear();
		const resumed = SessionManager.open(session.getSessionFile()!);
		expect(await loadSessionBaseline(resumed, () => true, run)).toEqual(baseline);
		expect(run).not.toHaveBeenCalled();
		expect(resumed.getEntries()).toHaveLength(2);
	});

	it("saves setup metadata in memory until the first conversation message flushes it", async () => {
		const root = fakeRepository();
		const session = SessionManager.create(root, directory());
		const baseline = await loadSessionBaseline(session, () => true, runner());
		addConversation(session);
		const resumed = SessionManager.open(session.getSessionFile()!);
		const run = runner();
		expect(await loadSessionBaseline(resumed, () => true, run)).toEqual(baseline);
		expect(run).not.toHaveBeenCalled();
	});

	it.each([
		{ untracked: {} },
		{ untracked: ["valid", 3] },
		{ base: "--bad-object-id" },
		{ scope: "invalid" },
		{ version: 2 },
		{ sessionId: "another-session" },
		{ root: "/different/repository" },
	])("recaptures malformed or inapplicable saved metadata: %j", async (override) => {
		const root = fakeRepository();
		const session = SessionManager.inMemory(root);
		session.appendCustomEntry("side-panel-baseline", {
			version: 1,
			sessionId: session.getSessionId(),
			root,
			base: headId,
			scope: "session",
			untracked: [],
			...override,
		});
		const run = runner();
		expect(await loadSessionBaseline(session, () => true, run)).toMatchObject({ base: baselineId });
		expect(run.mock.calls.map(([args]) => args[0])).toEqual(["stash", "rev-parse", "ls-files", "update-ref"]);
	});

	it("does not store a capture in another session if the manager is switched during capture", async () => {
		const session = SessionManager.inMemory(fakeRepository());
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = runner();
		run.mockImplementationOnce(async () => {
			await gate;
			return ok(`${baselineId}\n`);
		});
		const pending = loadSessionBaseline(session, () => true, run);
		session.newSession();
		release();
		await pending;
		expect(session.getEntries()).toEqual([]);
		expect(run.mock.calls.some(([args]) => args[0] === "update-ref")).toBe(false);
	});

	it("rechecks the active session after the reference write before appending metadata", async () => {
		const session = SessionManager.inMemory(fakeRepository());
		const run = runner();
		const defaults = run.getMockImplementation()!;
		run.mockImplementation(async (...args) => {
			if (args[0][0] === "update-ref") session.newSession();
			return defaults(...args);
		});
		await loadSessionBaseline(session, () => true, run);
		expect(session.getEntries()).toEqual([]);
	});

	it("does not append metadata after another session becomes active on a different manager", async () => {
		const session = SessionManager.inMemory(fakeRepository());
		let active = true;
		const run = runner();
		const defaults = run.getMockImplementation()!;
		run.mockImplementation(async (...args) => {
			if (args[0][0] === "update-ref") active = false;
			return defaults(...args);
		});
		await loadSessionBaseline(session, () => active, run);
		expect(session.getEntries()).toEqual([]);
	});

	it("does not retain the virtual empty tree before a repository has its first commit", async () => {
		const session = SessionManager.inMemory(fakeRepository());
		const run = vi.fn<GitRunner>(async () => ok());
		expect(await loadSessionBaseline(session, () => true, run)).toMatchObject({ base: emptyTreeId });
		expect(run).toHaveBeenCalledTimes(3);
		expect(session.getEntries()).toHaveLength(1);
	});

	it("reports a reference write failure without saving an unprotected baseline", async () => {
		const session = SessionManager.inMemory(fakeRepository());
		const run = runner();
		const defaults = run.getMockImplementation()!;
		run.mockImplementation(async (...args) =>
			args[0][0] === "update-ref"
				? { status: "failed", reason: "error", message: "read-only repository" }
				: defaults(...args),
		);
		expect(await loadSessionBaseline(session, () => true, run)).toEqual({
			status: "error",
			message: "Could not preserve diff baseline: read-only repository",
		});
		expect(session.getEntries()).toEqual([]);
	});

	it("captures fresh baselines for forks instead of inheriting another session's metadata", async () => {
		const root = fakeRepository();
		const session = SessionManager.create(root, directory());
		addConversation(session);
		await loadSessionBaseline(session, () => true, runner());
		const fork = SessionManager.forkFrom(session.getSessionFile()!, root, directory());
		const run = runner();
		await loadSessionBaseline(fork, () => true, run);
		expect(run).toHaveBeenCalledTimes(4);
		expect(fork.getEntries().at(-1)).toMatchObject({ data: { sessionId: fork.getSessionId() } });
	});
});

function addRecordedWrite(session: SessionManager, path: string, isError = false): void {
	const tool = fauxToolCall("write", { path, content: "unused" }, { id: "reused-call" });
	session.appendMessage(fauxAssistantMessage(tool));
	session.appendMessage({
		role: "toolResult",
		toolCallId: tool.id,
		toolName: tool.name,
		content: [],
		isError,
		timestamp: 0,
	});
}

describe("saved session edit paths", () => {
	it("recovers completed writes and worker edits from disk across branches without opening the named files", async () => {
		const root = directory();
		const session = SessionManager.create(root, directory());
		const branchRoot = session.appendMessage({ role: "user", content: "Make edits", timestamp: 0 });
		addRecordedWrite(session, "first-branch.txt");
		session.appendCustomEntry(WORKER_FILE_CHANGE_ENTRY, {
			workerId: "worker-1",
			path: join(root, "interrupted.txt"),
		});
		session.branch(branchRoot);
		addRecordedWrite(session, "failed.txt", true);
		const completed = join(root, "worker-report.txt");
		session.appendCustomMessageEntry("planning-result", "Worker report", true, {
			result: { workerId: "worker-2", editedFiles: [{ path: completed, ranges: [] }] },
		});
		const delegation = fauxToolCall("subagent", { agent: "worker", task: "Edit worker-failed.txt" });
		session.appendMessage(fauxAssistantMessage(delegation));
		session.appendMessage({
			role: "toolResult",
			toolCallId: delegation.id,
			toolName: delegation.name,
			content: [],
			isError: true,
			timestamp: 0,
			details: {
				results: [
					{ workerId: "worker-failed", editedFiles: [{ path: join(root, "worker-failed.txt"), ranges: [] }] },
				],
			},
		});
		session.appendCustomEntry(WORKER_FILE_CHANGE_ENTRY, { workerId: "worker-2", path: completed });
		session.appendCustomEntry(WORKER_FILE_CHANGE_ENTRY, { workerId: "worker-3", path: "not-absolute.txt" });

		const reopened = SessionManager.open(session.getSessionFile()!);
		const history = new SessionEditHistory();
		const signal = new AbortController().signal;
		const getEntries = vi.spyOn(reopened, "getEntries");
		const edits = await history.update(reopened, signal);
		expect(edits.files.map((file) => file.path)).toEqual([
			"first-branch.txt",
			"interrupted.txt",
			"worker-report.txt",
			"worker-failed.txt",
		]);
		expect(edits.hasMore).toBe(false);
		expect(edits.files.every((file) => file.rows.length === 0)).toBe(true);
		reopened.appendCustomEntry(WORKER_FILE_CHANGE_ENTRY, { workerId: "worker-4", path: join(root, "continued.txt") });
		expect((await history.update(reopened, signal)).files.map((file) => file.path)).toEqual([
			"first-branch.txt",
			"interrupted.txt",
			"worker-report.txt",
			"worker-failed.txt",
			"continued.txt",
		]);
		expect(getEntries).not.toHaveBeenCalled();
	});

	it("uses only the last successful edit's saved lines and sanitizes display-only diffs", async () => {
		const root = directory();
		const session = SessionManager.create(root, directory());
		addConversation(session);
		const path = "nested/example.ts";
		for (const diff of ["+1 stale", "- 4 old\n+ 4 new\u001b[31m\n+ 5 more", "+1 failed"]) {
			const tool = fauxToolCall("edit", { path });
			session.appendMessage(fauxAssistantMessage(tool));
			session.appendMessage({
				role: "toolResult",
				toolCallId: tool.id,
				toolName: tool.name,
				content: [],
				isError: diff.includes("failed"),
				timestamp: 0,
				details: { diff },
			});
		}
		const history = new SessionEditHistory();
		const signal = new AbortController().signal;
		const resumed = SessionManager.open(session.getSessionFile()!);
		const { files } = await history.update(resumed, signal);
		expect(files).toMatchObject([
			{
				path,
				added: 2,
				removed: 1,
				rows: [
					{ kind: "removed", oldNumber: 4, text: "old" },
					{ kind: "added", newNumber: 4, text: "new [31m" },
					{ kind: "added", newNumber: 5, text: "more" },
				],
			},
		]);
		addRecordedWrite(resumed, path);
		expect((await history.update(resumed, signal)).files).toMatchObject([{ path, rows: [] }]);
	});

	it("does not attribute copied writes to a fork in another working directory", async () => {
		const source = SessionManager.create(directory(), directory());
		addConversation(source);
		addRecordedWrite(source, "copied.txt");
		const target = directory();
		const fork = SessionManager.forkFrom(source.getSessionFile()!, target, directory());
		expect(fork.getInheritedEntryCount()).toBe(3);
		addRecordedWrite(fork, "local.txt");

		const reopened = SessionManager.open(fork.getSessionFile()!);
		expect(reopened.getCwd()).toBe(target);
		const history = new SessionEditHistory();
		expect((await history.update(reopened, new AbortController().signal)).files.map((file) => file.path)).toEqual([
			"local.txt",
		]);
	});

	it("starts attributing a legacy fork at a local marker rather than consulting its parent", async () => {
		const source = SessionManager.create(directory(), directory());
		addConversation(source);
		addRecordedWrite(source, "ambiguous.txt");
		const fork = SessionManager.forkFrom(source.getSessionFile()!, directory(), directory());
		const file = fork.getSessionFile()!;
		writeFileSync(file, readFileSync(file, "utf8").replace(/,"inheritedEntryCount":\d+/, ""));
		rmSync(source.getSessionFile()!);

		const reopened = SessionManager.open(file);
		expect(reopened.getInheritedEntryCount()).toBeUndefined();
		await loadSessionBaseline(reopened, () => true);
		addRecordedWrite(reopened, "new.txt");
		const resumed = SessionManager.open(file);
		await loadSessionBaseline(resumed, () => true);
		const history = new SessionEditHistory();
		expect((await history.update(resumed, new AbortController().signal)).files.map((file) => file.path)).toEqual([
			"new.txt",
		]);
		expect(
			resumed
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "side-panel-edit-origin"),
		).toHaveLength(1);
	});
});

describe("global side panel settings", () => {
	it("defaults to disabled with an automatic width", () => {
		const settings = SettingsManager.inMemory();
		expect(settings.getSidePanelEnabled()).toBe(false);
		expect(settings.getSidePanelWidth()).toBeUndefined();
	});

	it("persists enabled and width independently and restores them in a new manager", async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ theme: "dark", sidePanel: { width: 56 } }));
		storage.withLock("project", () => JSON.stringify({ sidePanel: { enabled: false, width: 44 } }));
		const settings = SettingsManager.fromStorage(storage);
		settings.setSidePanelEnabled(true);
		await settings.flush();
		const resumed = SettingsManager.fromStorage(storage);
		expect(resumed.getSidePanelEnabled()).toBe(true);
		expect(resumed.getSidePanelWidth()).toBe(56);
		resumed.setSidePanelWidth(72);
		await resumed.flush();
		const restarted = SettingsManager.fromStorage(storage);
		expect(restarted.getSidePanelEnabled()).toBe(true);
		expect(restarted.getSidePanelWidth()).toBe(72);
		expect(restarted.getGlobalSettings().theme).toBe("dark");
		expect(restarted.getProjectSettings().sidePanel).toEqual({ enabled: false, width: 44 });
	});

	it.each([0, -1, 1.5, "wide", null, Number.MAX_SAFE_INTEGER + 1])(
		"ignores invalid width from a settings file: %j",
		(width) => {
			const storage = new InMemorySettingsStorage();
			storage.withLock("global", () => JSON.stringify({ sidePanel: { enabled: "yes", width } }));
			const settings = SettingsManager.fromStorage(storage);
			expect(settings.getSidePanelEnabled()).toBe(false);
			expect(settings.getSidePanelWidth()).toBeUndefined();
		},
	);
});

const gitAvailable = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

function git(root: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe.skipIf(!gitAvailable)("saved diff baselines with real git", () => {
	it("survives restart and git pruning without changing the index, worktree, or stash list", async () => {
		vi.stubEnv("GIT_AUTHOR_NAME", "test");
		vi.stubEnv("GIT_AUTHOR_EMAIL", "test@example.com");
		vi.stubEnv("GIT_COMMITTER_NAME", "test");
		vi.stubEnv("GIT_COMMITTER_EMAIL", "test@example.com");
		const root = directory();
		git(root, "init", "--quiet");
		writeFileSync(join(root, "tracked.txt"), "initial\n");
		git(root, "add", "tracked.txt");
		git(root, "commit", "--quiet", "-m", "initial");
		writeFileSync(join(root, "tracked.txt"), "initial\nBEFORE\n");
		writeFileSync(join(root, "scratch.txt"), "pre-existing untracked\n");
		const status = git(root, "status", "--porcelain");
		const index = git(root, "write-tree");
		const session = SessionManager.create(root, directory());
		addConversation(session);
		const baseline = await loadSessionBaseline(session, () => true);
		expect(baseline.status).toBe("ready");
		expect(git(root, "status", "--porcelain")).toBe(status);
		expect(git(root, "write-tree")).toBe(index);
		expect(git(root, "stash", "list")).toBe("");
		writeFileSync(join(root, "tracked.txt"), "initial\nBEFORE\nAFTER\n");
		writeFileSync(join(root, "worker-added.txt"), "new untracked content\n");
		git(root, "gc", "--prune=now");
		const resumed = SessionManager.open(session.getSessionFile()!);
		const restored = await loadSessionBaseline(resumed, () => true);
		expect(restored).toEqual(baseline);
		const snapshot = await loadChanges(restored, new AbortController().signal);
		if (snapshot?.status !== "ready") throw new Error("Expected ready changes");
		expect(snapshot.files.map((file) => file.path)).toEqual(["tracked.txt", "worker-added.txt"]);
		expect(snapshot.files[1]?.isUntracked).toBe(true);
		const diff = await loadFileDiff(snapshot, snapshot.files[0]!, new AbortController().signal);
		if (diff?.status !== "ready") throw new Error("Expected ready diff");
		expect(diff.rows.filter((row) => row.kind === "added").map((row) => row.text)).toEqual(["AFTER"]);
	});
});
