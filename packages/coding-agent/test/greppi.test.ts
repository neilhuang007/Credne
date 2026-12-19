// Greppi keeps shell semantics and filters only what reaches the model.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type ClassifierContext,
	type ClassifierResult,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "../src/core/tools/bash.ts";
import { greppiCommand, surroundingLines } from "../src/core/tools/greppi-command.ts";
import subagentExtension from "../src/extensions/subagent/index.ts";
import { WORKER_FLAG } from "../src/extensions/subagent/worker-prompt.ts";
import { createHarness, getMessageText, getToolResult } from "./suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "greppi-"));
	writeFileSync(join(cwd, "one.txt"), "needle one\nnonmatch\nneedle two\n");
	writeFileSync(join(cwd, "two words.ts"), "export function needle() {\n  return rejectHeader();\n}\n");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(command: string, options?: BashToolOptions) {
	return createBashTool(cwd, options).execute("search", { command });
}

describe("greppi shell contract", () => {
	it.each([
		"-n needle one.txt",
		"-rniHE 'needle|never' .",
		"-n -e 'needle' -e nonmatch one.txt",
		"-e 'needle' -- 'two words.ts'",
		"-H -- needle one.txt 'two words.ts'",
		"-r --include='*.ts' 'needle' .",
		"-i 'NEEDLE' 'two words.ts'",
		"-c needle one.txt",
		"-q needle one.txt",
		"-nHb needle one.txt",
		"-o needle one.txt",
		"-rlZ needle .",
		"-z needle one.txt",
		"-C1 'needle' one.txt",
		"-n absent one.txt",
		"-n needle missing",
		"-n '[' one.txt",
		"--help",
	])("keeps the original structured output and status for %s", async (args) => {
		const expected = await run(`grep ${args}`);
		const result = await run(`greppi ${args}`);
		expect(result.structuredContent).toMatchObject({
			...(expected.structuredContent as Record<string, unknown>),
			wall_time_seconds: expect.any(Number),
		});
		expect(result.isError).toBe(expected.isError);
	});

	it("does not forward the question, translate the grep pattern, or consume a pattern file", async () => {
		writeFileSync(join(cwd, "patterns"), "needle.*two\n");
		const result = await run("greppi --question 'show one' -- -n -f patterns one.txt");
		expect(result.structuredContent).toMatchObject({ output: "3:needle two\n", exit_code: 0 });
		expect(getMessageText(result)).toContain("one.txt:3:needle two");
	});

	it("handles input pipes, output pipes and redirects with no omissions or status messages", async () => {
		const command = `printf 'abc\\nZ9\\nZZ\\n' | greppi -E 'Z(9|Z)' | sort > 'out file'`;
		await run(command);
		expect(readFileSync(join(cwd, "out file"), "utf8")).toBe("Z9\nZZ\n");
		const result = await run("greppi --question 'Test?' -- -n needle < one.txt | cat");
		expect(getMessageText(result)).toBe("1:needle one\n3:needle two\n");
		const status = await run("greppi absent one.txt; echo $?");
		expect(getMessageText(status)).toBe("1\n");
	});

	it("preserves compound commands and dynamic arguments rather than guessing where grep output goes", async () => {
		const result = await run(`term=needle; greppi -n "$term" one.txt | head -n 1; echo done`);
		expect(getMessageText(result)).toBe("1:needle one\ndone\n");
	});

	it("rejects a blank question in direct commands and pipelines", async () => {
		const command = "greppi --question '  \t ' -- -n needle one.txt";
		await expect(run(command)).rejects.toThrow("expected --question");
		const piped = await run(`printf data | ${command}`);
		expect(piped.structuredContent).toMatchObject({
			exit_code: 2,
			output: expect.stringContaining("expected --question"),
		});
	});

	it("preserves mixed encoding files even when an unmatching neighbor is not UTF8", async () => {
		// This occurs on Pylint 5859. Asking grep for context makes GNU grep report a binary
		// match for an otherwise ordinary result, so the extra lines must be gathered separately.
		writeFileSync(join(cwd, "legacy.txt"), Buffer.from("needle\ncaf\u00e9\n", "latin1"));
		const expected = await run("grep -nH needle legacy.txt");
		const actual = await session().run("greppi -nH needle legacy.txt");
		expect(actual.structuredContent).toMatchObject({
			...(expected.structuredContent as Record<string, unknown>),
			wall_time_seconds: expect.any(Number),
		});
	});

	it("lets the shell resolve globs without inventing an unexpanded source path", async () => {
		const result = await run("greppi -n needle *.ts");
		expect(getMessageText(result)).not.toContain("*.ts:");
		expect(result.structuredContent).toMatchObject({ output: "1:export function needle() {\n" });
	});

	it("keeps binary notices alongside bounded text hits in mixed output", async () => {
		const rows = Array.from({ length: 1000 }, (_, i) => `source.ts\0${i + 1}:needle ${i}\n`).join("");
		const diagnostic = "Binary file binary.dat matches\n";
		const fake = session((request) => relevantLines(request, "needle 0"));
		const exec = vi.fn(async (_command: string, _cwd: string, { onData }: { onData: (data: Buffer) => void }) => {
			onData(Buffer.from(diagnostic + rows));
			return { exitCode: 0 };
		});
		const result = await fake.run("greppi -rnH needle .", { operations: { exec } });
		expect(result.structuredContent).toMatchObject({ output: diagnostic + rows.replaceAll("\0", ":"), exit_code: 0 });
		expect(getMessageText(result)).toContain("Binary file binary.dat matches");
		expect(getMessageText(result)).toContain("source.ts:1:needle 0");
		expect(Buffer.byteLength(getMessageText(result))).toBeLessThanOrEqual(8192);
		expect(exec).toHaveBeenCalledOnce();
	});

	it("bounds a single giant line and forwards bytes across arbitrary chunk boundaries", async () => {
		const row = "needle ".repeat(180000);
		const source = Buffer.from(`long.ts\0${1}:${row}\nlong.ts\0${2}:needle ok\n`);
		const result = await run("greppi -rH needle .", {
			operations: {
				async exec(_command, _cwd, { onData }) {
					for (let start = 0; start < source.length; start += 2049) onData(source.subarray(start, start + 2049));
					return { exitCode: 0 };
				},
			},
		});
		expect(result.structuredContent).toMatchObject({ truncated: true, exit_code: 0 });
		expect(getMessageText(result)).toContain("long.ts:2:needle ok");
		expect(Buffer.byteLength(getMessageText(result))).toBeLessThan(8192);
		const spill = result.details?.fullOutputPath;
		if (!spill) throw new Error("Expected an output file");
		try {
			expect(readFileSync(spill, "utf8")).toBe(`long.ts:${row}\nlong.ts:needle ok\n`);
		} finally {
			rmSync(spill);
		}
	});

	it("keeps native diagnostics on errors and does not invoke Jev when grep found no lines", async () => {
		const fake = session();
		expect(getMessageText(await fake.run("greppi -n needle missing"))).toContain("missing");
		expect(getMessageText(await fake.run("greppi -n absent one.txt"))).toContain("Command exited with code 1");
		expect(fake.requests).toEqual([]);
	});
});

const receipt = {
	input: 6,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 7,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function session(
	answer: (request: ClassifierContext) => Partial<ClassifierResult> | Promise<Partial<ClassifierResult>> = () => ({}),
	messages: AgentMessage[] = [],
	available = ["jev-latest"],
) {
	const requests: ClassifierContext[] = [];
	const executeTool = vi.fn(async () => ({
		isError: false,
		result: { content: [{ type: "text", text: "The call ends at rejectHeader." }], usage: receipt },
	}));
	const modelRegistry = {
		getAvailableOfType: async () =>
			available.map((id) => ({
				id,
				api: "typesafe-system-one",
				provider: id === "gemini-decision-1" ? "pool:google" : "pool:typesafe",
			})),
		classify: async (model: { id: string; provider: string }, request: ClassifierContext) => {
			requests.push(request);
			return {
				provider: model.provider,
				model: model.id,
				answers: {},
				usage: receipt,
				stopReason: "stop",
				...(await answer(request)),
			};
		},
	};
	// The stub models only the parts of ExtensionToolContext that the Bash tool calls.
	const tools = [{ name: "subagent" }];
	const ctx = {
		cwd,
		sessionManager: { buildSessionProjection: () => ({ messages }) },
		modelRegistry,
		tools,
		executeTool,
	} as unknown as ExtensionToolContext;
	return {
		requests,
		tools,
		ctx,
		executeTool,
		run: (command: string, options: BashToolOptions = {}, signal?: AbortSignal) =>
			createBashToolDefinition(cwd, { exposeSessionEnvironment: false, ...options }).execute(
				"search",
				{ command },
				signal,
				undefined,
				ctx,
			),
	};
}

function candidateLines(request: ClassifierContext): string[] {
	return Object.values(request.state.document as Record<string, { lines: string }>).flatMap((file) =>
		file.lines.split("\n"),
	);
}

function scoreLines(request: ClassifierContext, score: (text: string) => number): Pick<ClassifierResult, "answers"> {
	const answers: ClassifierResult["answers"] = {};
	for (const row of candidateLines(request)) {
		const [id] = row.split("|", 1);
		answers[id] = { type: "bool", probability: score(row) };
	}
	return { answers };
}

function relevantLines(request: ClassifierContext, needle: string, probability = 0.93) {
	return scoreLines(request, (row) => (row.includes(needle) ? probability : 0.01));
}

describe("greppi selection", () => {
	it("asks about each line independently and keeps the original grep output for scripts", async () => {
		const fake = session((request) => relevantLines(request, "needle two"));
		const result = await fake.run("greppi -n needle one.txt");
		expect(fake.requests).toHaveLength(1);
		const { questions } = fake.requests[0];
		expect(Object.keys(questions)).toEqual(["L000", "L001", "L002"]);
		for (const [key, value] of Object.entries(questions)) {
			expect(value.type).toBe("bool");
			expect(value.instructions).toContain(`\`${key}\``);
			expect(value.instructions).toContain("`document.F0`");
		}
		expect(getMessageText(result)).toContain("one.txt:3:needle two");
		expect(getMessageText(result)).not.toContain("needle one");
		expect(result.structuredContent).toMatchObject({ output: "1:needle one\n3:needle two\n" });
	});

	it("keeps supporting evidence at the cutoff and drops weaker hits", async () => {
		const fake = session((request) => scoreLines(request, (row) => (row.includes("rejectHeader") ? 0.3 : 0.299)));
		const result = await fake.run("greppi -n needle 'two words.ts'");
		expect(getMessageText(result)).toContain("two words.ts-2-  return rejectHeader();");
		expect(getMessageText(result)).not.toContain("function needle");
		expect(getMessageText(result)).toContain("partial evidence");
	});

	it("ranks files by their strongest line across batches and restores source order", async () => {
		writeFileSync(join(cwd, "dense.ts"), "needle strong\n".repeat(10));
		writeFileSync(join(cwd, "sparse.ts"), `needle context\n${"needle weak\n".repeat(255)}needle best\n`);
		const fake = session((request) =>
			scoreLines(request, (row) => {
				if (row.includes("best")) return 0.99;
				if (row.includes("strong")) return 0.9;
				if (row.includes("context")) return 0.4;
				return 0.1;
			}),
		);
		const result = await fake.run("greppi -n needle dense.ts sparse.ts");
		const text = getMessageText(result);
		expect(text).toMatch(/^sparse.ts:1:needle context\n--\nsparse.ts:257:needle best\ndense.ts:1:needle strong/);
		expect(text).not.toContain("weak");
		expect(fake.requests.length).toBeGreaterThan(1);
		expect(fake.requests.flatMap(candidateLines)).toHaveLength(267);
		expect(result.usage?.totalTokens).toBe(7 * fake.requests.length);
	});

	it.each([
		{ model: "jev-latest", maxLines: 32, concurrency: 16 },
		{ model: "gemini-decision-1", maxLines: 192, concurrency: 4 },
	])(
		"scores each line once with bounded concurrency and stable ties for $model",
		async ({ model, maxLines, concurrency }) => {
			const rows = Array.from({ length: 1000 }, (_, i) => `needle ${i + 1}`);
			writeFileSync(join(cwd, "large.ts"), rows.join("\n"));
			let active = 0;
			let peak = 0;
			const fake = session(
				async (request) => {
					peak = Math.max(peak, ++active);
					await new Promise((resolve) =>
						setTimeout(resolve, candidateLines(request)[0].includes("match 1:") ? 20 : 1),
					);
					active--;
					return scoreLines(request, (row) => (/needle (?:[1-9]|1[01]|999|1000)$/.test(row) ? 0.93 : 0.01));
				},
				[],
				[model],
			);
			const result = await fake.run("greppi -n needle large.ts");
			expect(peak).toBe(concurrency);
			expect(fake.requests).toHaveLength(Math.ceil(rows.length / maxLines));
			const seen = fake.requests.flatMap(candidateLines).map((line) => line.split(":", 2)[1]);
			expect(seen).toEqual(rows);
			for (const request of fake.requests) {
				expect(request.state.windows).toBeUndefined();
				expect(Object.keys(request.questions).length).toBeLessThanOrEqual(maxLines);
				expect(Object.keys(request.questions)).toHaveLength(candidateLines(request).length);
				expect(Object.values(request.questions).every(({ type }) => type === "bool")).toBe(true);
			}
			expect(getMessageText(result)).toContain("large.ts:1:needle 1\n");
			expect(getMessageText(result)).toContain("large.ts:999:needle 999");
			expect(getMessageText(result)).not.toContain("large.ts:1000:needle 1000");
			expect(result.usage?.totalTokens).toBe(7 * fake.requests.length);
		},
	);

	it("retains only unscored literal hits on a batch error and charges every call", async () => {
		writeFileSync(join(cwd, "large.ts"), "needle\n".repeat(256));
		const fake = session((request) => {
			if (candidateLines(request).some((line) => line.includes("match 256:"))) return { stopReason: "error" };
			return relevantLines(request, "match 7:");
		});
		const result = await fake.run("greppi -n needle large.ts");
		expect(fake.requests).toHaveLength(8);
		expect(result.usage?.totalTokens).toBe(56);
		expect(getMessageText(result)).toContain("large.ts:7:needle");
		expect(getMessageText(result)).not.toContain("large.ts:224:needle");
		expect(getMessageText(result)).toContain("large.ts:225:needle");
		expect(getMessageText(result)).not.toContain("large.ts:1:needle");
		expect(getMessageText(result)).toContain("partial");
	});

	it("keeps rejected content out of the next parent turn and accounts for the lookup once", async () => {
		const harness = await createHarness({ cwd });
		try {
			await harness.session.bindExtensions({});
			const fake = session((request) => relevantLines(request, "needle two"));
			Object.assign(harness.session.extensionRunner.getModelRegistry(), fake.ctx.modelRegistry);
			let visible: string[] = [];
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "greppi -n needle one.txt" }), {
					stopReason: "toolUse",
				}),
				(context) => {
					visible = context.messages.filter((message) => message.role === "toolResult").map(getMessageText);
					return fauxAssistantMessage("done");
				},
			]);
			await harness.session.prompt("Find the second match.");
			expect(visible).toHaveLength(1);
			expect(visible[0]).toContain("one.txt:3:needle two");
			expect(visible[0]).not.toContain("needle one");
			expect(fake.requests[0].state.request).toBe("Find the second match.");
			expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "usage")).toMatchObject([
				{ kind: "greppi", provider: "pool:typesafe", model: "jev-latest", usage: { totalTokens: 7 } },
			]);
		} finally {
			harness.cleanup();
		}
	});

	it("uses at most four visible turns, no thinking, and selects a relevant nonmatching line", async () => {
		const messages: AgentMessage[] = [
			"hidden old task",
			"read header",
			"change to check",
			"find validation",
			"show rejection",
		].map((content) => ({ role: "user", content, timestamp: 1 }));
		messages.push(
			fauxAssistantMessage([
				fauxThinking("private"),
				fauxText("Visible answer"),
				fauxToolCall("bash", { command: "ls" }),
				fauxToolCall("bash", { command: "pwd" }),
			]),
		);
		messages.push({
			role: "toolResult",
			toolName: "read",
			toolCallId: "t",
			timestamp: 2,
			isError: false,
			content: [{ type: "text", text: "prior tool output" }],
		});
		const command = "greppi -n needle 'two words.ts'";
		messages.push(fauxAssistantMessage(fauxToolCall("bash", { command }, { id: "search" })));
		const fake = session(
			(request) =>
				request.questions.filter
					? { answers: { filter: { type: "bool", probability: 0.8 } } }
					: relevantLines(request, "return rejectHeader"),
			messages,
		);
		const result = await fake.run(command);
		expect(fake.requests).toHaveLength(2);
		expect(fake.requests[0].state).toEqual({
			command,
			previousTurn: "assistant: Visible answer\nbash: ls\nbash: pwd",
		});
		expect(fake.requests[1].state).toMatchObject({
			request: "read header\nchange to check\nfind validation\nshow rejection",
			recent: "assistant: Visible answer\ntoolResult: prior tool output",
		});
		expect(JSON.stringify(fake.requests)).not.toContain("private");
		expect(getMessageText(result)).toContain("two words.ts-2-  return rejectHeader();");
		expect(result.structuredContent).toMatchObject({ output: "1:export function needle() {\n" });
		expect(result.usage?.totalTokens).toBe(14);
	});

	it("uses both ends of a long request, preserves tool roles and caps preceding context", async () => {
		const fake = session(
			() => ({}),
			[
				{ role: "user", content: `Locate the header.\n${"x".repeat(15000)}\nActually the payload.`, timestamp: 1 },
				{
					role: "toolResult",
					toolName: "read",
					toolCallId: "result",
					timestamp: 2,
					isError: false,
					content: [{ type: "text", text: "a\n".repeat(2000) }],
				},
			],
		);
		await fake.run("greppi -n needle one.txt");
		const state = fake.requests[0].state;
		expect(state.request).toMatch(/^Locate the header\.[\s\S]+Actually the payload\.$/);
		expect(String(state.request).length).toBeLessThanOrEqual(1024);
		expect(state.recent).toMatch(/^toolResult: /);
		expect(String(state.recent).split("\n").length).toBeLessThanOrEqual(500);
	});

	it("reads a quoted file through the same backend and discards mismatched windows", async () => {
		const commands: string[] = [];
		const fake = session((request) => relevantLines(request, "stale"));
		await fake.run("greppi -rn needle .", {
			operations: {
				async exec(command, _cwd, { onData }) {
					commands.push(command);
					if (commands.length === 1) onData(Buffer.from("a'b.ts\0" + "2:needle\n"));
					else onData(Buffer.from("0:1:stale\n0:2:wrong anchor\n"));
					return { exitCode: 0 };
				},
			},
		});
		expect(commands).toHaveLength(2);
		expect(commands[1]).toContain("'a'\\''b.ts'");
		expect(JSON.stringify(fake.requests)).not.toContain("stale");
	});

	it("reads different ranges in one awk process and keeps file ids across skipped paths", async () => {
		const rows = Array.from({ length: 220 }, (_, i) => `row ${i + 1}`);
		writeFileSync(join(cwd, "-f"), rows.join("\n"));
		writeFileSync(join(cwd, "name=value.ts"), rows.join("\n"));
		const shell = createLocalBashOperations();
		const commands: string[] = [];
		const lines = await surroundingLines(
			[
				{ path: "-f", number: 160, text: "row 160", match: true },
				{ path: "missing.ts", number: 1, text: "row 1", match: true },
				{ path: ".", number: 1, text: "row 1", match: true },
				{ path: "one.txt", number: 1, text: "stale", match: true },
				{ path: "name=value.ts", number: 1, text: "row 1", match: true },
				{ path: "-f", number: 4, text: "row 4", match: true },
			],
			async (command, onData, signal) => {
				commands.push(command);
				await shell.exec(command, cwd, { onData, signal });
			},
			new AbortController().signal,
		);
		expect(commands).toHaveLength(1);
		expect(commands[0].match(/\bcommand awk\b/g)).toHaveLength(1);
		const ranges = [...rows.slice(0, 54), ...rows.slice(109, 210)];
		const neighbors = ranges.filter((row) => row !== "row 4" && row !== "row 160");
		expect(lines.map(({ path, text }) => `${path}:${text}`)).toEqual([
			...neighbors.map((row) => `-f:${row}`),
			...rows.slice(1, 51).map((row) => `name=value.ts:${row}`),
		]);
	});

	it("does not evaluate literal shell text in matched file names during context collection", async () => {
		writeFileSync(join(cwd, "literal'$(echo injected).ts"), "needle\nvalidNeighbor\n");
		const fake = session((request) => relevantLines(request, "validNeighbor"));
		const result = await fake.run("greppi -rn needle .");
		expect(getMessageText(result)).toContain("literal'$(echo injected).ts-2-validNeighbor");
	});

	it("prefers source by default and preserves explicit documentation intent", async () => {
		writeFileSync(join(cwd, "manual.md"), "manual needle\n");
		const plain = await run("greppi -rn needle .");
		expect(getMessageText(plain)).toMatch(/^\.\/two words\.ts:1:/);
		const docs = await run("greppi --question 'Find the manual.md docs' -- -rn needle .");
		expect(getMessageText(docs)).toMatch(/^\.\/manual\.md:1:/);
	});

	it("merges overlapping windows, preserves source order and marks omissions", async () => {
		const rows = Array.from({ length: 150 }, (_, i) => `row ${i + 1}`);
		rows[60] = rows[64] = "needle";
		rows[10] = rows[114] = "selected";
		writeFileSync(join(cwd, "source"), rows.join("\n"));
		const fake = session(
			(request) =>
				request.questions.trace
					? { answers: { trace: { type: "bool", probability: 0.1 } } }
					: relevantLines(request, "selected"),
			[],
			["jev-latest", "gemini-decision-1"],
		);
		const result = await fake.run("greppi --question 'Find the selected lines' -- -n needle source");
		expect(result.details?.greppi).toBe("Gemini routing · Jev ranking");
		const excerpts = fake.requests.slice(1).flatMap(candidateLines);
		expect(excerpts).toHaveLength(105);
		expect(excerpts[0]).toBe("L000| 11:selected");
		expect(excerpts.filter((line) => line.includes("| match "))).toEqual([
			"L018| match 61:needle",
			"L022| match 65:needle",
		]);
		expect(excerpts.at(-1)).toBe("L008| 115:selected");
		expect(getMessageText(result)).toContain("source-11-selected\n--\nsource-115-selected");
	});

	it("prints selected context like grep and excludes rejected files even for broad lookups", async () => {
		writeFileSync(join(cwd, "busy.ts"), "needle unrelated\n".repeat(400));
		writeFileSync(join(cwd, "small.ts"), "before\nneedle selected\nafter\n");
		const fake = session((request) => scoreLines(request, (row) => (row.includes("unrelated") ? 0.02 : 0.8)));
		const result = await fake.run("greppi -n needle busy.ts small.ts");
		const text = getMessageText(result);
		expect(text).toContain("small.ts-1-before\nsmall.ts:2:needle selected\nsmall.ts-3-after");
		expect(text).not.toContain("busy.ts:");
		expect(result.structuredContent).toMatchObject({ output: expect.stringContaining("busy.ts:1:needle unrelated") });
		for (const request of fake.requests) {
			expect(request.state).not.toHaveProperty("recent");
			expect(request.state.command).toBe("greppi -n needle busy.ts small.ts");
			expect(request.questions.L000.instructions).toContain("`command`");
		}
	});

	it("distinguishes no relevant evidence from a nonzero grep status", async () => {
		writeFileSync(join(cwd, "large.ts"), "needle\n".repeat(300));
		const fake = session((request) => relevantLines(request, "needle", 0.08));
		const result = await fake.run("greppi -n needle large.ts");
		expect(fake.requests.flatMap(candidateLines)).toHaveLength(300);
		expect(getMessageText(result)).toContain("Grep matched. No source lines selected.");
		expect(result.structuredContent).toMatchObject({ exit_code: 0 });
		expect(result.isError).toBeFalsy();
	});

	it("scores duplicate paths and overlapping nonblank lines only once", async () => {
		writeFileSync(join(cwd, "repeat.ts"), "needle\n   \ncontext\nneedle\n");
		const fake = session((request) => relevantLines(request, "needle"));
		const result = await fake.run("greppi -n needle repeat.ts repeat.ts");
		expect(fake.requests.flatMap(candidateLines)).toEqual([
			"L000| match 1:needle",
			"L001| 3:context",
			"L002| match 4:needle",
		]);
		expect(result.structuredContent).toMatchObject({ output: "repeat.ts:1:needle\nrepeat.ts:4:needle\n".repeat(2) });
	});

	it("marks the evidence limit even when the entire file fits in the shortlist", async () => {
		writeFileSync(join(cwd, "positive.ts"), "needle\n".repeat(13));
		const fake = session((request) => relevantLines(request, "needle"));
		const result = await fake.run("greppi -n needle positive.ts");
		expect(candidateLines(fake.requests[0])).toHaveLength(13);
		expect(getMessageText(result).match(/^positive.ts:/gm)).toHaveLength(12);
		expect(getMessageText(result)).toContain("partial results");
		expect(result.structuredContent).toMatchObject({ output: expect.stringContaining("13:needle") });
	});

	it("keeps lexical matches on failure, malformed output or no Jev", async () => {
		for (const fake of [
			session(() => ({ stopReason: "error" })),
			session((request) => relevantLines(request, "needle", Number.NaN)),
			session(),
			session(
				() => {
					throw new Error("unexpected provider");
				},
				[],
				["gpt-6-luna"],
			),
		]) {
			const result = await fake.run("greppi -n needle one.txt");
			expect(getMessageText(result)).toContain("one.txt:1:needle one");
			expect(getMessageText(result)).toContain("lexical");
		}
	});

	it("limits model text and classifier input while retaining the raw result for scripts", async () => {
		const raw = "needle ".repeat(50);
		writeFileSync(join(cwd, "many.ts"), `${raw}\n`.repeat(1000));
		const fake = session(() => ({}), [{ role: "user", content: "X".repeat(50_000), timestamp: 0 }]);
		const result = await fake.run("greppi -rn needle many.ts");
		expect(getMessageText(result)).toContain("partial results");
		expect(Buffer.byteLength(getMessageText(result))).toBeLessThanOrEqual(8192);
		expect(result.structuredContent).toMatchObject({ exit_code: 0, truncated: false });
		expect(fake.requests.length).toBeGreaterThan(1);
		for (const request of fake.requests) {
			expect(Buffer.byteLength(JSON.stringify(request.state))).toBeLessThan(18000);
			expect(Object.keys(request.questions).length).toBeLessThanOrEqual(192);
		}
		if (result.details?.fullOutputPath) rmSync(result.details.fullOutputPath);
	});
});

describe("greppi file ranking", () => {
	it("keeps a named declaration and its neighbors when many files mention the same terms", async () => {
		for (let i = 0; i < 15; i++) {
			writeFileSync(join(cwd, `caller${i}.ts`), "// Where is the SessionManager class declared?\n");
		}
		writeFileSync(
			join(cwd, "session.ts"),
			`${"const sessionValue = session;\n".repeat(250)}export class SessionManager {\n  start() {}\n}\n`,
		);
		const fake = session((request) =>
			request.questions.trace
				? { answers: { trace: { type: "bool", probability: 0.1 } } }
				: relevantLines(request, "start()"),
		);
		const result = await fake.run(
			"greppi --question 'Where is the SessionManager class declared?' -- -rni session .",
		);
		expect(getMessageText(result)).toContain("session.ts-252-  start() {}");
		expect(getMessageText(result)).toContain("partial results");
	});

	it.each([
		["-rni auth src/", "auth"],
		["-rn -e auth -eLogin -- src/", "auth\nLogin"],
		["--recursive --regexp=auth --regexp Login --include='*.ts' src/", "auth\nLogin"],
		["-rn -f patterns --file=more -- src/", ""],
		["-rn -- -auth src/", "-auth"],
	])("separates pattern and path terms from flags in %s", (args, expected) => {
		const lookup = greppiCommand(`greppi --question 'Where is auth?' -- ${args}`);
		expect(lookup.source?.patterns).toBe(expected);
		expect(lookup.source?.paths).toEqual(["src/"]);
		expect(lookup.lookup).toBe(`greppi ${args}`);
	});

	it("prioritizes relevant paths and definitions over imports, even in a large import list", async () => {
		writeFileSync(join(cwd, "auth.ts"), "export class Auth {}\n");
		writeFileSync(join(cwd, "greppi.ts"), "import { Auth } from './other';\n".repeat(20));
		writeFileSync(join(cwd, "handler.ts"), "export class Auth {}\n");
		writeFileSync(join(cwd, "caller.ts"), "new Auth();\n");
		const result = await run("greppi -ni Auth greppi.ts caller.ts handler.ts auth.ts");
		const files = [
			...new Set(
				getMessageText(result)
					.split("\n")
					.filter((row) => row.includes(".ts:"))
					.map((row) => row.split(":")[0]),
			),
		];
		expect(files).toEqual(["auth.ts", "handler.ts", "caller.ts", "greppi.ts"]);
	});
});

describe("greppi routing", () => {
	const question = "greppi --question 'How does rejectHeader reach the UI?' -- -n needle one.txt";
	it.each(["one.txt", "src/*.ts", '"$ROOT"', `"\${ROOT}"/src/[ab]?.ts`])(
		"routes a trace with %s before running any command",
		async (target) => {
			const fake = session(() => ({ answers: { trace: { type: "bool", probability: 0.95 } } }));
			const exec = vi.fn(async () => ({ exitCode: 0 }));
			const result = await fake.run(
				`greppi --question 'How does rejectHeader reach the UI?' -- -n needle ${target}`,
				{ operations: { exec } },
			);
			expect(fake.executeTool).toHaveBeenCalledExactlyOnceWith(
				"subagent",
				{
					agent: "explorer",
					task: `How does rejectHeader reach the UI?\n\ngreppi -n needle ${target}`,
					tier: "light",
					turn: 0,
				},
				{ signal: undefined },
			);
			expect(exec).not.toHaveBeenCalled();
			expect(getMessageText(result)).toBe("The call ends at rejectHeader.");
			expect(result.usage).toEqual(receipt);
		},
	);

	it.each(["*.ts", '"$ROOT"'])("leaves expansion of %s to grep lookup after routing", async (target) => {
		const fake = session(() => ({ answers: { trace: { type: "bool", probability: 0.1 } } }));
		const result = await fake.run(`greppi --question 'Find needle' -- -n needle ${target}`, {
			commandPrefix: "ROOT='two words.ts'",
		});
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0].state).toMatchObject({ question: "Find needle", command: `greppi -n needle ${target}` });
		expect(fake.executeTool).not.toHaveBeenCalled();
		expect(getMessageText(result)).toBe("1:export function needle() {\n");
		expect(result.structuredContent).toMatchObject({ output: getMessageText(result), exit_code: 0 });
	});

	it.each([
		'greppi --question "$ASK" -- -n needle *.ts',
		"greppi --question 'Trace?' -- -n needle *.ts | cat",
		"greppi --question 'Trace?' -- -n needle *.ts > found && cat found",
		`greppi --question 'Trace?' -- -n needle "$(printf 'two words.ts')"`,
	])("leaves dynamic questions and shell composition to Bash in %s", async (command) => {
		const fake = session(() => ({ answers: { trace: { type: "bool", probability: 1 } } }));
		const result = await fake.run(command, { commandPrefix: "ASK='Trace?'" });
		expect(fake.requests).toEqual([]);
		expect(getMessageText(result)).toBe("1:export function needle() {\n");
	});

	it("defaults an uncertain question to lookup, accounts for both decisions and keeps the question separate", async () => {
		const fake = session((request) =>
			request.questions.trace
				? { answers: { trace: { type: "bool", probability: 0.6 } } }
				: relevantLines(request, "needle two"),
		);
		const result = await fake.run(question);
		expect(fake.executeTool).not.toHaveBeenCalled();
		expect(fake.requests).toHaveLength(2);
		expect(fake.requests[1].state.question).toBe("How does rejectHeader reach the UI?");
		expect(getMessageText(result)).toContain("one.txt:3:needle two");
		expect(result.usage?.totalTokens).toBe(14);
	});

	it("retains a simple question as the goal of every batch with or without delegation", async () => {
		writeFileSync(join(cwd, "auth.ts"), "auth\n".repeat(300));
		for (const delegate of [true, false]) {
			const fake = session(
				(request) =>
					request.questions.trace
						? { answers: { trace: { type: "bool", probability: 0.02 } } }
						: relevantLines(request, "match 300:"),
				[{ role: "user", content: "Earlier request", timestamp: 1 }],
			);
			if (!delegate) fake.tools.length = 0;
			const result = await fake.run("greppi --question 'Where is auth?' -- -n auth auth.ts");
			expect(fake.executeTool).not.toHaveBeenCalled();
			expect(fake.requests.filter((r) => r.questions.trace)).toHaveLength(delegate ? 1 : 0);
			const batches = fake.requests.filter((r) => r.state.document);
			expect(batches.length).toBeGreaterThan(1);
			for (const request of batches) {
				expect(request.state).toMatchObject({ question: "Where is auth?", command: "greppi -n auth auth.ts" });
				expect(request.questions.L000.instructions).toContain("`question`");
			}
			expect(getMessageText(result)).toContain("auth.ts:300:auth");
		}
	});

	it("charges a session once per classification even when the command is cancelled", async () => {
		const controller = new AbortController();
		const onGreppiResult = vi.fn();
		const aborted = session(() => {
			controller.abort();
			return { answers: { trace: { type: "bool", probability: 0.94 } } };
		});
		await expect(aborted.run(question, { onGreppiResult }, controller.signal)).rejects.toThrow();
		expect(aborted.executeTool).not.toHaveBeenCalled();
		expect(onGreppiResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage: receipt }));

		onGreppiResult.mockClear();
		const lookup = session((request) =>
			request.questions.trace
				? { answers: { trace: { type: "bool", probability: 0.1 } } }
				: relevantLines(request, "needle two"),
		);
		const result = await lookup.run(question, { onGreppiResult });
		expect(onGreppiResult).toHaveBeenCalledTimes(2);
		expect(result.usage).toBeUndefined();
	});

	it("scores worker questions without routing or invoking Explorer even when subagent is visible", async () => {
		const fake = session((request) =>
			request.questions.trace
				? { answers: { trace: { type: "bool", probability: 1 } } }
				: relevantLines(request, "needle two"),
		);
		const options = { isWorker: () => true };
		expect(getMessageText(await fake.run(`${question} | cat`, options))).toBe("1:needle one\n3:needle two\n");
		expect(fake.requests).toEqual([]);
		const result = await fake.run(question, options);
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0].state.question).toBe("How does rejectHeader reach the UI?");
		expect(fake.requests[0].questions.L000.instructions).toContain("`question`");
		expect(getMessageText(result)).toContain("one.txt:3:needle two");
		expect(getMessageText(result)).not.toContain("needle one");
		expect(result.structuredContent).toMatchObject({ output: "1:needle one\n3:needle two\n", exit_code: 0 });
		await fake.run("greppi -n needle one.txt", options);
		expect(fake.requests).toHaveLength(2);
		expect(fake.requests.every((request) => !request.questions.trace)).toBe(true);
		expect(fake.executeTool).not.toHaveBeenCalled();
	});

	it("honors the session worker flag set after Bash was registered", async () => {
		const extensionsResult = await createTestExtensionsResult([subagentExtension]);
		const harness = await createHarness({ cwd, resourceLoader: createTestResourceLoader({ extensionsResult }) });
		try {
			extensionsResult.runtime.flagValues.set(WORKER_FLAG, true);
			await harness.session.bindExtensions({});
			const fake = session((request) => relevantLines(request, "needle two"));
			Object.assign(harness.session.extensionRunner.getModelRegistry(), fake.ctx.modelRegistry);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: question }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Find the relevant line.");
			const result = getToolResult(harness, "bash");
			expect(getMessageText(result)).toContain("one.txt:3:needle two");
			expect(result.nestedCalls?.calls ?? []).toHaveLength(0);
			expect(fake.requests).toHaveLength(1);
			expect(fake.requests[0].state.question).toBe("How does rejectHeader reach the UI?");
			expect(fake.requests[0].questions.trace).toBeUndefined();
		} finally {
			harness.cleanup();
		}
	});

	it("obeys the harness tool hooks when Explorer is blocked and records the nested call", async () => {
		const harness = await createHarness({
			cwd,
			extensionFactories: [
				subagentExtension,
				(pi) =>
					pi.on("tool_call", (event) => {
						if (event.toolName === "subagent") return { block: true, reason: "search disabled" };
					}),
			],
		});
		try {
			await harness.session.bindExtensions({});
			const fake = session(() => ({ answers: { trace: { type: "bool", probability: 1 } } }));
			Object.assign(harness.session.extensionRunner.getModelRegistry(), fake.ctx.modelRegistry);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: question }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Trace this call.");
			const result = getToolResult(harness, "bash");
			expect(getMessageText(result)).toContain("search disabled");
			expect(result.isError).toBe(true);
			expect(result.nestedCalls?.calls).toMatchObject([{ name: "subagent", status: "error" }]);
			expect(result.usage).toBeUndefined();
			expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "usage")).toMatchObject([
				{ kind: "greppi", provider: "pool:typesafe", model: "jev-latest", usage: { totalTokens: 7 } },
			]);
		} finally {
			harness.cleanup();
		}
	});

	it("starts the real Explorer dispatcher with a clean worker conversation", async () => {
		const harness = await createHarness({ cwd, extensionFactories: [subagentExtension] });
		const previous = process.argv[1];
		const log = join(cwd, "explorer.jsonl");
		const task = JSON.stringify({ log, streaming: true });
		try {
			// Reuse the RPC worker fixture so only the child model is simulated.
			process.argv[1] = fileURLToPath(new URL("./fixtures/subagent-model-worker.mjs", import.meta.url));
			await harness.session.bindExtensions({});
			const fake = session(() => ({ answers: { trace: { type: "bool", probability: 0.97 } } }));
			Object.assign(harness.session.extensionRunner.getModelRegistry(), fake.ctx.modelRegistry);
			const command = `greppi --question '${task}' -- -rn needle .`;
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Parent context stays here.");
			const result = getToolResult(harness, "bash");
			expect(getMessageText(result)).toContain("Final authoritative response");
			expect(result.nestedCalls?.calls).toMatchObject([{ name: "subagent" }]);
			const first = JSON.parse(readFileSync(log, "utf8").split("\n", 1)[0]);
			expect(first.history).toEqual([`${task}\n\ngreppi -rn needle .`]);
			expect(fake.requests).toHaveLength(1);
		} finally {
			process.argv[1] = previous;
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
	});

	it("restores follow up tools after an Explorer call inside a saved Bash result", async () => {
		const sessionManager = SessionManager.inMemory(cwd);
		const call = fauxToolCall("bash", { command: question });
		sessionManager.appendMessage({ role: "user", content: "Trace the call.", timestamp: 1 });
		sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
		sessionManager.appendMessage({
			role: "toolResult",
			toolName: "bash",
			toolCallId: call.id,
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text: "Found." }],
			nestedCalls: { complete: true, calls: [{ id: `${call.id}/1`, name: "subagent", status: "ok" }] },
		});
		const harness = await createHarness({ cwd, sessionManager, extensionFactories: [subagentExtension] });
		try {
			await harness.session.bindExtensions({});
			harness.setResponses([
				(context) => {
					expect(getCurrentTools(context.messages).map((tool) => tool.name)).toContain("list_agents");
					return fauxAssistantMessage("done");
				},
			]);
			await harness.session.prompt("Continue.");
		} finally {
			harness.cleanup();
		}
	});
});
