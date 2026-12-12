import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { fauxAssistantMessage, type JsonValue } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportFromFile } from "../../src/core/export-html/index.ts";
import { serializeSessionBranch } from "../../src/core/session-export.ts";
import { type CustomEntry, parseSessionEntries, SessionManager } from "../../src/core/session-manager.ts";
import { emptyUsage, type SingleResult } from "../../src/extensions/subagent/runner.ts";
import { readWorkerStates } from "../../src/extensions/subagent/worker-store.ts";

describe("SessionManager.saveCustomEntry", () => {
	it("saves custom entries and includes them in tree traversal", () => {
		const session = SessionManager.inMemory();

		// Save a message
		const msgId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		// Save a custom entry
		const customId = session.appendCustomEntry("my_data", { foo: "bar" });

		// Save another message
		const msg2Id = session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});

		// Custom entry should be in entries
		const entries = session.getEntries();
		expect(entries).toHaveLength(3);

		const customEntry = entries.find((e) => e.type === "custom") as CustomEntry;
		expect(customEntry).toBeDefined();
		expect(customEntry.customType).toBe("my_data");
		expect(customEntry.data).toEqual({ foo: "bar" });
		expect(customEntry.id).toBe(customId);
		expect(customEntry.parentId).toBe(msgId);

		// Tree structure should be correct
		const path = session.getBranch();
		expect(path).toHaveLength(3);
		expect(path[0].id).toBe(msgId);
		expect(path[1].id).toBe(customId);
		expect(path[2].id).toBe(msg2Id);

		// buildSessionContext should work (custom entries skipped in messages)
		const ctx = session.buildSessionContext();
		expect(ctx.messages).toHaveLength(2); // only message entries
	});
});

describe("persisted worker report details", () => {
	let directory: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "pi-worker-report-"));
	});

	afterEach(() => {
		rmSync(directory, { force: true, recursive: true });
	});

	// #9: Disk compaction must not change the report available in a restored session or portable export.
	it("stores large reports compactly and restores their full details through load, fork, and export", async () => {
		const session = SessionManager.create(directory, join(directory, "sessions"));
		const run: SingleResult = {
			workerId: randomUUID(),
			agent: "worker",
			agentSource: "builtin",
			task: "Find the output",
			status: "completed",
			exitCode: 0,
			messages: [fauxAssistantMessage(`Result "雪"\n\uD800\n`.repeat(16_384))],
			stderr: "",
			usage: emptyUsage(),
			editedFiles: [{ path: join(directory, "work.txt"), ranges: ["L1-L2"] }],
		};
		const plannedId = randomUUID();
		const notice = { workerId: plannedId, result: { ...run, workerId: plannedId } };
		session.appendCustomMessageEntry("planning-result", "Planning report as sent", true, notice);
		session.appendMessage({ role: "user", content: "Start", timestamp: 0 });
		const details = { mode: "single", results: [run], usage: run.usage };
		const resultId = session.appendMessage({
			role: "toolResult",
			toolName: "subagent",
			toolCallId: "call",
			content: [{ type: "text", text: "Tool result as sent" }],
			details: JSON.parse(JSON.stringify(details)) as JsonValue,
			isError: false,
			timestamp: 1,
		});
		const file = session.getSessionFile()!;
		const raw = readFileSync(file, "utf8");
		const plain = serializeSessionBranch(session);
		expect(Buffer.byteLength(raw)).toBeLessThan(Buffer.byteLength(plain) / 10);
		expect(raw.match(/"packedWorkerReportDetails"/g)).toHaveLength(2);
		expect(raw).toContain("Planning report as sent");
		expect(raw).toContain("Tool result as sent");
		expect(raw).not.toContain("雪");
		expect(parseSessionEntries(raw).slice(1)).toEqual(session.getEntries());

		const reopened = SessionManager.open(file);
		expect(reopened.getEntries()).toEqual(session.getEntries());
		expect(reopened.buildSessionContext()).toEqual(session.buildSessionContext());
		const restored = readWorkerStates(reopened);
		expect(restored.get(run.workerId!)?.runs).toEqual([run]);
		expect(restored.get(plannedId)?.runs).toEqual([notice.result]);
		const jsonl = serializeSessionBranch(reopened);
		expect(jsonl).not.toContain("packedWorkerReportDetails");
		expect(parseSessionEntries(jsonl).slice(1)).toEqual(reopened.getEntries());
		const output = join(directory, "report.html");
		await exportFromFile(file, output);
		const html = readFileSync(output, "utf8");
		const data = html.match(/<script id="session-data" type="application\/json">([^<]*)<\/script>/)?.[1];
		expect(JSON.parse(Buffer.from(data!, "base64").toString("utf8")).entries).toEqual(reopened.getEntries());

		const fork = SessionManager.forkFrom(file, directory, join(directory, "forks"));
		const branchedFile = reopened.createBranchedSession(resultId)!;
		rmSync(file);
		expect(SessionManager.open(fork.getSessionFile()!).getEntries()).toEqual(session.getEntries());
		expect(SessionManager.open(branchedFile).getEntries()).toEqual(session.getEntries());
	});

	it("keeps legacy details untouched and writes small, incompressible, or unrelated details plainly", () => {
		const session = SessionManager.create(directory, join(directory, "sessions"));
		session.appendMessage({ role: "user", content: "Start", timestamp: 0 });
		const little = { result: "short" };
		const unrelated = { result: "unrelated\n".repeat(16_384) };
		const unique = { result: randomBytes(32_768).toString("base64") };
		session.appendCustomMessageEntry("subagent-result", "Small", true, little);
		session.appendCustomMessageEntry("other-result", "Unrelated", true, unrelated);
		session.appendCustomMessageEntry("planning-result", "Incompressible", true, unique);
		const raw = readFileSync(session.getSessionFile()!, "utf8");
		expect(raw).not.toContain("packedWorkerReportDetails");
		expect(parseSessionEntries(raw).slice(1)).toEqual(session.getEntries());

		const legacy = SessionManager.inMemory(directory);
		legacy.appendMessage({ role: "user", content: "Start", timestamp: 0 });
		const legacyId = legacy.appendCustomMessageEntry("subagent-result", "Legacy", true, unrelated);
		const old = serializeSessionBranch(legacy);
		const legacyPath = join(directory, "legacy.jsonl");
		writeFileSync(legacyPath, old);
		const reopened = SessionManager.open(legacyPath);
		expect(reopened.getEntry(legacyId)).toEqual(legacy.getEntry(legacyId));
		reopened.appendMessage({ role: "user", content: "Continue", timestamp: 1 });
		expect(readFileSync(legacyPath, "utf8").startsWith(old)).toBe(true);
	});

	it("retains outer messages and their original envelope when compact details cannot be decoded safely", () => {
		const session = SessionManager.create(directory, join(directory, "sessions"));
		session.appendMessage({ role: "user", content: "Start", timestamp: 0 });
		const file = session.getSessionFile()!;
		const plain = readFileSync(file, "utf8");
		const data = deflateSync(JSON.stringify({ output: "a".repeat(64 * 1024) })).toString("base64");
		const codec = "deflate-base64-v1";
		const entries = [
			{ codec, bytes: 8 * 1024, data: "abcd" },
			{ codec, bytes: 8 * 1024, data },
			{ codec, bytes: 32 * 1024 * 1024, data },
			{ codec: "future-format", bytes: 64 * 1024, data },
		].map((packedWorkerReportDetails) => ({
			type: "custom_message",
			customType: "subagent-result",
			id: randomUUID(),
			parentId: session.getLeafId(),
			timestamp: new Date().toISOString(),
			content: "Still visible",
			display: true,
			packedWorkerReportDetails,
		}));
		writeFileSync(file, `${plain}${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		const reopened = SessionManager.open(file);
		expect(reopened.getEntries().slice(1)).toEqual(entries);
		expect(reopened.buildSessionContext().messages.at(-1)).toMatchObject({ content: "Still visible" });
		const fork = SessionManager.forkFrom(file, directory, join(directory, "forks"));
		expect(fork.getEntries().slice(1)).toEqual(entries);
	});
});
