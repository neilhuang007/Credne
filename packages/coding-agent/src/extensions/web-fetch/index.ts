// The `web_fetch` tool: the broker reads a URL on this machine with oh-my-pi's native reader; no model or account.
import { rm } from "node:fs/promises";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "../../core/extensions/types.ts";
import { GreppiJev, jevFallbackNotice, recentContext } from "../../core/tools/greppi.ts";
import { contextAnchors, GreppiSource, type SourceLine } from "../../core/tools/greppi-command.ts";
import { fitExcerpts, shortlist } from "../../core/tools/greppi-rank.ts";
import { DEFAULT_MAX_BYTES, formatSize, sliceHead, truncateHead } from "../../core/tools/truncate.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import { type BrokerClient, fetchBroker } from "../accounts/client.ts";
import { createAccountBrokerClient } from "../accounts/index.ts";

/** Where the fetched text went and how the keyword lines were chosen. */
export interface WebFetchDetails {
	/** The URL the page came from after redirects. */
	url: string;
	/** The saved full text, or the saved binary content. */
	path: string;
	/** Greppi's account of the keyword selection, such as falling back to lexical matches without Jev. */
	notice?: string;
}

/** `truncated` marks content made from a download the reader stopped at its byte limit. */
type FetchedPage =
	| { kind: "page"; url: string; markdown: string; truncated: boolean }
	| { kind: "blob"; url: string; mime: string; extension: string; data: Buffer; truncated: boolean };

/** What one result form shows, before the closing note on an incomplete download. */
interface Shown {
	text: string;
	notice?: string;
	usage?: Usage;
}

const INCOMPLETE =
	"[The download stopped at the reader's size limit: the saved file holds only the start of the content.]";

// Adapted from Claude Code's WebFetch description and approved in this form.
const description = `Fetches a URL, converts the page to markdown, and with \`keywords\` returns only the lines that match.

- Fails on authenticated/private URLs — use an authenticated MCP tool or \`gh\` for those instead.`;

/** Longer than the broker's own 60 second limit, so the broker's explanation arrives first. */
const FETCH_TIMEOUT_MS = 90_000;

/**
 * Registers `web_fetch`. The page is read and converted by the broker; key word lines are picked by Greppi's pipeline.
 * The files it saves in the OS temp directory are deleted when the session's extension runtime shuts down.
 */
export default function webFetchExtension(pi: ExtensionAPI): void {
	const client = createAccountBrokerClient();
	const saved = new Set<string>();
	const save = async (extension: string, data: string | Uint8Array) => {
		const path = await writeOutputFile("pi-web-fetch", extension, data);
		saved.add(path);
		return path;
	};
	// Every shutdown reason, reload included: the new runtime would no longer know these paths. A result that names a
	// deleted file stays in the history; the agent can fetch the page again.
	pi.on("session_shutdown", async () => {
		const paths = [...saved];
		saved.clear();
		await Promise.all(paths.map((path) => rm(path, { force: true })));
	});
	pi.registerTool({
		name: "web_fetch",
		label: "Web fetch",
		description,
		parameters: Type.Object({
			url: Type.String({ description: "The URL to fetch content from" }),
			keywords: Type.Optional(Type.String({ description: "The key words to search for in the fetched content" })),
		}),
		async execute(_toolCallId, { url, keywords }, signal, _onUpdate, ctx): Promise<AgentToolResult<WebFetchDetails>> {
			const target = URL.parse(url);
			if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) {
				throw new Error("web_fetch accepts only http and https URLs.");
			}
			const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
			const page = await fetchPage(client, target.href, signal ? AbortSignal.any([signal, timeout]) : timeout);
			const words = keywords?.trim();
			let path: string;
			let shown: Shown;
			if (page.kind === "blob") {
				path = await save(page.extension, page.data);
				const kind = `${page.mime}, ${formatSize(page.data.length)}`;
				shown = { text: `[Binary content ${page.url} (${kind}) saved to ${path}]` };
			} else {
				path = await save(".md", page.markdown);
				shown = words
					? await keywordLines(page.markdown, words, page.url, path, ctx, signal)
					: { text: pageHead(page.markdown, path) };
			}
			return {
				content: [{ type: "text", text: page.truncated ? `${shown.text}\n${INCOMPLETE}` : shown.text }],
				details: { url: page.url, path, ...(shown.notice && { notice: shown.notice }) },
				...(shown.usage && { usage: shown.usage }),
			};
		},
	});
}

/** Asks the broker to read `url`. Its refusals arrive as `{error}` with the reader's reason. */
async function fetchPage(client: BrokerClient, url: string, signal: AbortSignal): Promise<FetchedPage> {
	const connection = await client.connect(signal);
	const response = await fetchBroker(`${connection.url}/credne/v1/fetch`, {
		method: "POST",
		headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
		body: JSON.stringify({ url }),
		signal,
	});
	const payload: unknown = await response.json().catch(() => undefined);
	// A broker started before this version is still serving other sessions.
	if (response.status === 404) {
		throw new Error("The running account broker has no web_fetch route. Restart it from /accounts.");
	}
	const error = field(payload, "error");
	if (!response.ok)
		throw new Error(typeof error === "string" && error ? error : `web_fetch failed (HTTP ${response.status}).`);
	return parsePage(payload, url);
}

// Broker responses are wire input: read only checked fields.
function field(value: unknown, key: string): unknown {
	return value !== null && typeof value === "object" && Object.hasOwn(value, key)
		? (value as Record<string, unknown>)[key]
		: undefined;
}

function parsePage(payload: unknown, requested: string): FetchedPage {
	const kind = field(payload, "kind");
	const url = field(payload, "url");
	const page = typeof url === "string" && url ? url : requested;
	const markdown = field(payload, "markdown");
	const truncated = field(payload, "truncated") === true;
	if (kind === "page" && typeof markdown === "string") return { kind, url: page, markdown, truncated };
	const data = field(payload, "data");
	const mime = field(payload, "mime");
	const extension = field(payload, "extension");
	if (kind === "blob" && typeof data === "string") {
		return {
			kind,
			url: page,
			mime: typeof mime === "string" && mime ? mime : "application/octet-stream",
			// The extension becomes part of a file name.
			extension: typeof extension === "string" && /^\.[A-Za-z0-9]{1,8}$/.test(extension) ? extension : ".bin",
			data: Buffer.from(data, "base64"),
			truncated,
		};
	}
	throw new Error("The account broker returned an unreadable web_fetch answer.");
}

/** The page within the default read limits, with the Bash tool's notice when it was cut. */
function pageHead(markdown: string, path: string): string {
	const truncation = truncateHead(markdown);
	if (!truncation.truncated) return markdown;
	if (truncation.firstLineExceedsLimit) {
		const size = formatSize(Buffer.byteLength(markdown.split("\n", 1)[0]));
		return `[Line 1 is ${size}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Full text: ${path}]`;
	}
	return `${truncation.content}\n\n[Showing lines 1-${truncation.outputLines} of ${truncation.totalLines}. Full text: ${path}]`;
}

/**
 * Greppi's pipeline over the saved text: every line containing a key word (case-insensitive) is a hit, the hits are
 * ranked, and Jev scores them with the five lines around each against the key words. Without Jev the ranked hits are
 * shown with their five lines on each side.
 */
async function keywordLines(
	markdown: string,
	keywords: string,
	url: string,
	path: string,
	ctx: ExtensionToolContext,
	signal: AbortSignal | undefined,
): Promise<Shown> {
	const terms = keywords.toLowerCase().split(/\s+/);
	const lines = markdown.split("\n");
	const source = new GreppiSource(false, [url], keywords, false, false);
	const hits = new Set<number>();
	for (const [index, line] of lines.entries()) {
		const lower = line.toLowerCase();
		if (!terms.some((term) => lower.includes(term))) continue;
		hits.add(index + 1);
		source.add(url, index + 1, line);
	}
	if (!hits.size) return { text: `No lines match "${keywords}". Full text: ${path}` };
	const matches = shortlist(source, keywords, keywords);
	const { request, recent } = recentContext(ctx.sessionManager.buildSessionProjection().messages);
	const state = { ...(request && { request }), ...(recent && { recent }), question: sliceHead(keywords, 2048) };
	const jev = new GreppiJev(ctx, signal);
	const line = (number: number, match: boolean): SourceLine => ({
		path: url,
		number,
		text: sliceHead(lines[number - 1], 512),
		match,
	});
	const shortlisted = new Set(matches.lines.map(({ number }) => number));
	const selection = await jev.select(
		{ lines: matches.lines, partial: source.partial || matches.partial },
		"question",
		state,
		async () =>
			around(matches.lines.slice(0, contextAnchors), lines.length)
				.filter((number) => !shortlisted.has(number))
				.map((number) => line(number, false)),
	);
	// Greppi's fallback skips context because reading it costs a process; the page is already in memory here.
	const candidates =
		selection.notice === jevFallbackNotice
			? around(selection.lines, lines.length).map((number) => line(number, hits.has(number)))
			: selection.lines;
	const reserve = Math.max(256, Buffer.byteLength(keywords) + Buffer.byteLength(path) + 64);
	const shown = fitExcerpts(candidates, reserve).flat();
	const rows: string[] = [];
	for (const [index, line] of shown.entries()) {
		if (index && shown[index - 1].number + 1 < line.number) rows.push("--");
		rows.push(`${line.number}${line.match ? ":" : "-"}${line.text}`);
	}
	const kept = shown.filter((line) => line.match).length;
	rows.push(`[Showing ${kept} of ${hits.size} lines matching "${keywords}". Full text: ${path}]`);
	return { text: rows.join("\n"), notice: selection.notice, usage: jev.usage };
}

/**
 * The line numbers within five lines of each anchor, each once, in priority order: the anchors in the order given, each
 * followed by its neighbours nearest first, so a cut at the output limit keeps the strongest hits and their closest lines.
 */
function around(anchors: SourceLine[], count: number): number[] {
	const numbers = new Set<number>();
	for (const { number } of anchors) {
		numbers.add(number);
		for (let distance = 1; distance <= 5; distance++) {
			if (number - distance >= 1) numbers.add(number - distance);
			if (number + distance <= count) numbers.add(number + distance);
		}
	}
	return [...numbers];
}
