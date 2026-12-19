// Covers the web_fetch tool: what it asks the broker, what it saves, and what the model receives.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type * as brokerClient from "../src/extensions/accounts/client.ts";
import webFetchExtension, { type WebFetchDetails } from "../src/extensions/web-fetch/index.ts";

// No test reaches a real broker or page: the client is a fake and `fetchBroker` answers for the broker.
const broker = vi.hoisted(() => ({
	connect: vi.fn(async () => ({ url: "http://127.0.0.1:1234", token: "broker-token", pid: 1 })),
}));
const fetchBroker = vi.hoisted(() => vi.fn());
vi.mock("../src/extensions/accounts/index.ts", () => ({ createAccountBrokerClient: () => broker }));
vi.mock("../src/extensions/accounts/client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof brokerClient>()),
	fetchBroker,
}));

const receipt = {
	input: 5,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 7,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const saved: string[] = [];
afterEach(() => {
	for (const path of saved.splice(0)) rmSync(path, { force: true });
});
beforeEach(() => {
	fetchBroker.mockReset();
	broker.connect.mockClear();
});

const page = (markdown: string, url = "https://example.org/docs") => Response.json({ kind: "page", url, markdown });

const loadWebFetch = () =>
	loadExtensionFromFactory(
		webFetchExtension,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
		"builtin:web-fetch",
	);

/**
 * Runs the tool against a fake Jev: `available` lists its classifier models, `score` rates each candidate line.
 * Each call loads the extension unless `extension` passes one in.
 */
async function fetchUrl(
	args: Record<string, unknown>,
	{
		score,
		available = ["jev-latest"],
		messages = [],
		extension,
	}: {
		score?: (row: string) => number;
		available?: string[];
		messages?: AgentMessage[];
		extension?: Awaited<ReturnType<typeof loadWebFetch>>;
	} = {},
) {
	const requests: ClassifierContext[] = [];
	const modelRegistry = {
		getAvailableOfType: async () => available.map((id) => ({ id, api: "typesafe-system-one" })),
		classify: async (_model: unknown, request: ClassifierContext): Promise<Partial<ClassifierResult>> => {
			requests.push(request);
			const answers: ClassifierResult["answers"] = {};
			for (const file of Object.values(request.state.document as Record<string, { lines: string }>)) {
				for (const row of file.lines.split("\n")) {
					answers[row.split("|", 1)[0]] = { type: "bool", probability: score?.(row) ?? 0.01 };
				}
			}
			return { provider: "pool:typesafe", model: "jev-latest", answers, usage: receipt, stopReason: "stop" };
		},
	};
	const ctx = { cwd: process.cwd(), modelRegistry, sessionManager: { buildSessionProjection: () => ({ messages }) } };
	const tool = (extension ?? (await loadWebFetch())).tools.get("web_fetch")!.definition;
	const result = await tool.execute("call", args as never, undefined, undefined, ctx as never);
	const details = result.details as WebFetchDetails;
	saved.push(details.path);
	return { result, details, text: (result.content[0] as { text: string }).text, requests };
}

const numbered = (count: number, line: (n: number) => string = (n) => `Line ${n}`) =>
	Array.from({ length: count }, (_, index) => line(index + 1)).join("\n");

describe("web_fetch without key words", () => {
	it("asks the broker to read the URL and returns a page within the limits whole, saving its full text", async () => {
		fetchBroker.mockResolvedValueOnce(page("# Docs\n\nShort page."));
		const { text, details } = await fetchUrl({ url: "https://example.org/docs" });
		expect(fetchBroker).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:1234/credne/v1/fetch", {
			method: "POST",
			headers: { authorization: "Bearer broker-token", "content-type": "application/json" },
			body: JSON.stringify({ url: "https://example.org/docs" }),
			signal: expect.any(AbortSignal),
		});
		expect(text).toBe("# Docs\n\nShort page.");
		expect(details.url).toBe("https://example.org/docs");
		expect(details.path).toMatch(/pi-web-fetch-[0-9a-f]{16}\.md$/);
		expect(readFileSync(details.path, "utf8")).toBe("# Docs\n\nShort page.");
	});

	it("cuts a long page at 2,000 lines and ends with the Bash tool's notice", async () => {
		const markdown = numbered(2500);
		fetchBroker.mockResolvedValueOnce(page(markdown));
		const { text, details } = await fetchUrl({ url: "https://example.org/docs" });
		expect(text).toBe(`${numbered(2000)}\n\n[Showing lines 1-2000 of 2500. Full text: ${details.path}]`);
		expect(readFileSync(details.path, "utf8")).toBe(markdown);
	});

	it("saves binary content with its extension and returns the path", async () => {
		fetchBroker.mockResolvedValueOnce(
			Response.json({
				kind: "blob",
				url: "https://example.org/logo.png",
				mime: "image/png",
				extension: ".png",
				data: Buffer.from([137, 80, 78, 71]).toString("base64"),
			}),
		);
		const { text, details } = await fetchUrl({ url: "https://example.org/logo.png" });
		expect(details.path).toMatch(/pi-web-fetch-[0-9a-f]{16}\.png$/);
		expect(text).toBe(`[Binary content https://example.org/logo.png (image/png, 4B) saved to ${details.path}]`);
		expect([...readFileSync(details.path)]).toEqual([137, 80, 78, 71]);
	});

	it("accepts only http and https URLs and reports the broker's reason for a failed read", async () => {
		await expect(fetchUrl({ url: "file:///etc/passwd" })).rejects.toThrow(
			"web_fetch accepts only http and https URLs.",
		);
		await expect(fetchUrl({ url: "not a url" })).rejects.toThrow("web_fetch accepts only http and https URLs.");
		expect(fetchBroker).not.toHaveBeenCalled();
		fetchBroker.mockResolvedValueOnce(
			Response.json(
				{ error: "Could not read https://example.org/x: Failed to fetch URL (HTTP 404)" },
				{ status: 502 },
			),
		);
		await expect(fetchUrl({ url: "https://example.org/x" })).rejects.toThrow(
			"Could not read https://example.org/x: Failed to fetch URL (HTTP 404)",
		);
		fetchBroker.mockResolvedValueOnce(Response.json({ error: "not found" }, { status: 404 }));
		await expect(fetchUrl({ url: "https://example.org/x" })).rejects.toThrow("Restart it from /accounts.");
	});
});

describe("web_fetch with key words", () => {
	// Hits on lines 20 and 60; every other line is filler.
	const markdown = numbered(80, (n) =>
		n === 20 ? "The fs.glob() method matches files." : n === 60 ? "See FS.GLOB options." : `Filler ${n}`,
	);

	it("lets Jev score each hit with the five lines around it and prints the kept lines with their line numbers", async () => {
		fetchBroker.mockResolvedValueOnce(page(markdown));
		const { result, text, details, requests } = await fetchUrl(
			{ url: "https://example.org/docs", keywords: "fs.glob" },
			{ score: (row) => (row.includes("matches files") || row.includes("Filler 21") ? 0.9 : 0.01) },
		);
		expect(requests).toHaveLength(1);
		const [request] = requests;
		expect(request.state.question).toBe("fs.glob");
		const rows = (request.state.document as Record<string, { path: string; lines: string }>).F0;
		expect(rows.path).toBe("https://example.org/docs");
		// Two hits and five lines on each side of both.
		const numbers = rows.lines.split("\n").map((row) => Number(/^L\d+\| (?:match )?(\d+):/.exec(row)![1]));
		expect(numbers).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65]);
		expect(text).toBe(
			[
				"20:The fs.glob() method matches files.",
				"21-Filler 21",
				`[Showing 1 of 2 lines matching "fs.glob". Full text: ${details.path}]`,
			].join("\n"),
		);
		expect(details.notice).toBe("Jev selection");
		expect(result.usage).toEqual(receipt);
		expect(readFileSync(details.path, "utf8")).toBe(markdown);
	});

	it("shows each ranked hit with its five lines before and after when Jev is unavailable", async () => {
		fetchBroker.mockResolvedValueOnce(page(markdown));
		const { text, details, requests, result } = await fetchUrl(
			{ url: "https://example.org/docs", keywords: "fs.glob" },
			{ available: [] },
		);
		expect(requests).toHaveLength(0);
		const context = (from: number, to: number) =>
			Array.from({ length: to - from + 1 }, (_, index) => `${from + index}-Filler ${from + index}`);
		expect(text).toBe(
			[
				...context(15, 19),
				"20:The fs.glob() method matches files.",
				...context(21, 25),
				"--",
				...context(55, 59),
				"60:See FS.GLOB options.",
				...context(61, 65),
				`[Showing 2 of 2 lines matching "fs.glob". Full text: ${details.path}]`,
			].join("\n"),
		);
		expect(details.notice).toBe("Jev unavailable, showing lexical matches");
		expect(result.usage).toBeUndefined();
	});

	it("merges overlapping context and keeps the strongest hits within 50 lines when Jev is unavailable", async () => {
		// Two hits three lines apart share one group. Eight plain hits are spread out; the strongest, a declaration named
		// after the key word, comes last.
		const weak = [3, 6, 40, 80, 120, 160, 200, 240];
		const strongest = "function glob(pattern) { return fs.glob(pattern); }";
		const crowded = numbered(300, (n) =>
			weak.includes(n) ? `fs.glob note ${n}` : n === 290 ? strongest : `Filler ${n}`,
		);
		fetchBroker.mockResolvedValueOnce(page(crowded));
		const { text } = await fetchUrl({ url: "https://example.org/docs", keywords: "fs.glob" }, { available: [] });
		const rows = text.split("\n");
		const numbers = rows.filter((row) => /^\d+[:-]/.test(row)).map((row) => Number.parseInt(row, 10));
		expect(numbers.length).toBeLessThanOrEqual(50);
		expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
		expect(rows).toContain(`290:${strongest}`);
		// Lines 1 to 11 hold both close hits and their context, with no gap between them.
		expect(rows.slice(0, 11)).toEqual([
			"1-Filler 1",
			"2-Filler 2",
			"3:fs.glob note 3",
			"4-Filler 4",
			"5-Filler 5",
			"6:fs.glob note 6",
			"7-Filler 7",
			"8-Filler 8",
			"9-Filler 9",
			"10-Filler 10",
			"11-Filler 11",
		]);
		const kept = rows.filter((row) => /^\d+:/.test(row)).length;
		expect(kept).toBeLessThan(9);
		expect(rows.at(-1)).toMatch(new RegExp(`^\\[Showing ${kept} of 9 lines matching "fs\\.glob"\\. Full text: `));
	});

	it("says no line matches and points at the saved text, without asking Jev", async () => {
		fetchBroker.mockResolvedValueOnce(page(markdown));
		const { text, details, requests } = await fetchUrl({ url: "https://example.org/docs", keywords: "readdir" });
		expect(text).toBe(`No lines match "readdir". Full text: ${details.path}`);
		expect(requests).toHaveLength(0);
	});
});

describe("saved files", () => {
	it("go to the OS temp directory and are deleted when the session shuts down, including files already gone", async () => {
		const extension = await loadWebFetch();
		fetchBroker
			.mockResolvedValueOnce(page("# Docs"))
			.mockResolvedValueOnce(page("# More docs"))
			.mockResolvedValueOnce(
				Response.json({
					kind: "blob",
					url: "https://example.org/a.png",
					mime: "image/png",
					extension: ".png",
					data: "AA==",
				}),
			);
		const paths: string[] = [];
		for (const url of ["https://example.org/docs", "https://example.org/more", "https://example.org/a.png"])
			paths.push((await fetchUrl({ url }, { extension })).details.path);
		for (const path of paths) {
			expect(dirname(path)).toBe(tmpdir());
			expect(existsSync(path)).toBe(true);
		}
		rmSync(paths[1]);
		const [shutdown] = extension.handlers.get("session_shutdown")!;
		await shutdown({ type: "session_shutdown", reason: "quit" }, {});
		for (const path of paths) expect(existsSync(path)).toBe(false);
	});
});

describe("refused targets", () => {
	it("passes the broker's refusal of a local or private address to the model unchanged", async () => {
		const refusal = "web_fetch does not fetch local or private addresses. For a local server, use curl via Bash.";
		fetchBroker.mockResolvedValueOnce(Response.json({ error: refusal }, { status: 403 }));
		await expect(fetchUrl({ url: "http://localhost:3000/" })).rejects.toThrow(new Error(refusal));
	});
});

describe("incomplete downloads", () => {
	const incomplete =
		"[The download stopped at the reader's size limit: the saved file holds only the start of the content.]";
	const cut = (body: Record<string, unknown>) =>
		Response.json({ url: "https://example.org/big", truncated: true, ...body });

	it("end every result form with a note that the saved file holds only the start", async () => {
		fetchBroker.mockResolvedValueOnce(cut({ kind: "page", markdown: "# Big\n\nStart of fs.glob docs" }));
		const plain = await fetchUrl({ url: "https://example.org/big" });
		expect(plain.text).toBe(`# Big\n\nStart of fs.glob docs\n${incomplete}`);

		fetchBroker.mockResolvedValueOnce(cut({ kind: "page", markdown: "# Big\n\nStart of fs.glob docs" }));
		const missing = await fetchUrl({ url: "https://example.org/big", keywords: "readdir" });
		expect(missing.text).toBe(`No lines match "readdir". Full text: ${missing.details.path}\n${incomplete}`);

		fetchBroker.mockResolvedValueOnce(cut({ kind: "page", markdown: "# Big\n\nStart of fs.glob docs" }));
		const hits = await fetchUrl({ url: "https://example.org/big", keywords: "fs.glob" }, { available: [] });
		expect(hits.text.split("\n").slice(-2)).toEqual([
			`[Showing 1 of 1 lines matching "fs.glob". Full text: ${hits.details.path}]`,
			incomplete,
		]);

		fetchBroker.mockResolvedValueOnce(
			cut({ kind: "blob", mime: "application/zip", extension: ".zip", data: "UEsDBA==" }),
		);
		const blob = await fetchUrl({ url: "https://example.org/big" });
		expect(blob.text).toBe(
			`[Binary content https://example.org/big (application/zip, 4B) saved to ${blob.details.path}]\n${incomplete}`,
		);
	});

	it("say nothing about completeness when the download was whole", async () => {
		fetchBroker.mockResolvedValueOnce(page("# Whole"));
		expect((await fetchUrl({ url: "https://example.org/docs" })).text).toBe("# Whole");
	});
});
