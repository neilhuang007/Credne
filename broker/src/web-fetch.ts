// The web_fetch route: reads one URL on this machine with oh-my-pi's native Reader. No account, model or session.
import { lookup } from "node:dns/promises";
import { BlockList, type IPVersion, isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { withProxyInit } from "@oh-my-pi/pi-ai/utils/proxy";
import { getRetryAfterMsFromHeaders } from "@oh-my-pi/pi-ai/utils/retry-after";
import { pdfToMarkdown, Reader, type ReaderOutput, type ReaderResponse, type ReaderStep } from "@oh-my-pi/pi-natives";
import { HttpError } from "./accounts.ts";
import { object, text } from "./wire.ts";

/**
 * What the route answers: the page as markdown, or other binary content as base64 with its MIME type. `truncated`
 * marks content made from a download cut at its byte limit.
 */
export type FetchedPage =
	| { kind: "page"; url: string; title?: string; markdown: string; truncated?: true }
	| { kind: "blob"; url: string; mime: string; extension?: string; data: string; truncated?: true };

/** How the route reaches the network. Tests pass their own to serve pages from a local server. */
export interface FetchNetwork {
	/** Every address `hostname` resolves to. */
	lookup(hostname: string): Promise<string[]>;
	/** `init` with the proxy that carries `url`, or undefined when the request goes direct. */
	proxy(url: URL, init: BunFetchRequestInit): BunFetchRequestInit | undefined;
	fetch(url: string, init: BunFetchRequestInit): Promise<Response>;
}

/** How long one read may take, every request and retry included. */
export const FETCH_TIMEOUT_MS = 60_000;

/** The tool's whole answer when a download would reach this machine or its networks. */
export const LOCAL_ADDRESS_REFUSAL =
	"web_fetch does not fetch local or private addresses. For a local server, use curl via Bash.";

const network: FetchNetwork = {
	lookup: async (hostname) =>
		(await lookup(hostname, { all: true, order: "ipv4first" })).map(({ address }) => address),
	// OMP's rules: PI_PROXY, then HTTP(S)_PROXY or ALL_PROXY, unless NO_PROXY or a local host bypasses them.
	proxy: (url, init) => {
		const proxied: BunFetchRequestInit | undefined = withProxyInit(url, init, Bun.env.PI_PROXY, "standard");
		return proxied?.proxy ? proxied : undefined;
	},
	// Resolved per call: the broker installs its proxy wrapper on `globalThis.fetch` after this module loads.
	fetch: (url, init) => fetch(url, init),
};

/** Answers `POST /credne/v1/fetch {url}`. Every fetching decision, site reader and conversion is the Reader's. */
export async function fetchPage(request: Request, net = network, timeoutMs = FETCH_TIMEOUT_MS): Promise<Response> {
	// Wire input: the URL is checked here as well as in the tool.
	const body = object(await request.json().catch(() => undefined));
	const url = URL.parse(text(body.url) ?? "");
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
		throw new HttpError(400, "url must be an http or https URL.");
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
	try {
		return Response.json(await readUrl(url.href, net, signal));
	} catch (error) {
		if (signal.aborted && !request.signal.aborted)
			throw new HttpError(504, `Fetching ${url.href} took longer than ${timeoutMs / 1000} seconds.`);
		throw error;
	}
}

// oh-my-pi's defaults: site readers on and no remote reader. Without a browser the reader never asks to browse.
async function readUrl(url: string, net: FetchNetwork, signal: AbortSignal): Promise<FetchedPage> {
	const reader = new Reader({ browser: false });
	let step = reader.open(url);
	// The reader describes a blob without its bytes or whether they were cut; the host keeps the response it came from.
	let last: ReaderResponse | undefined;
	while (step.kind !== "done") {
		last =
			step.kind === "fetch"
				? await send(step, net, signal)
				: { status: 0, url: step.url!, headers: [], error: "No browser is available." };
		step = await reader.resolve(last);
	}
	return finished(url, step.output, last);
}

/** The longest Retry-After wait the one retry honors. */
const MAX_RETRY_WAIT_MS = 5_000;

/** One fetch step: the body cut at the step's byte limit, and one retry when the step allows it. */
async function send(step: ReaderStep, net: FetchNetwork, signal: AbortSignal): Promise<ReaderResponse> {
	for (let attempt = 0; ; attempt++) {
		let response: ReaderResponse;
		let wait = 0;
		try {
			const { answer, url } = await download(step, net, signal);
			wait = getRetryAfterMsFromHeaders(answer.headers) ?? 0;
			response = {
				status: answer.status,
				url,
				headers: [...answer.headers].map(([name, value]) => ({ name, value })),
				...(await capped(answer, step.maxBytes)),
			};
		} catch (error) {
			signal.throwIfAborted();
			// A refused target or redirect ends the read; only transport failures go back to the reader.
			if (error instanceof HttpError) throw error;
			response = {
				status: 0,
				url: step.url!,
				headers: [],
				error: error instanceof Error ? error.message : String(error),
			};
		}
		if (attempt > 0 || !retryable(step.retry, response.status)) return response;
		await sleep(Math.min(wait, MAX_RETRY_WAIT_MS), undefined, { signal });
	}
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

/** Follows redirects by hand so every hop passes the address check. Answers the last response and its URL. */
async function download(step: ReaderStep, net: FetchNetwork, signal: AbortSignal) {
	let url = withoutTrailingDot(new URL(step.url!));
	let method = step.method ?? "GET";
	let body = step.body && new Uint8Array(step.body);
	const headers = new Headers(step.headers?.map(({ name, value }) => [name, value]));
	for (let hop = 0; ; hop++) {
		const answer = await connect(url, { method, headers, body, redirect: "manual", signal }, net);
		const location = answer.headers.get("location");
		if (!REDIRECT_STATUSES.has(answer.status) || location === null) return { answer, url: url.href };
		await answer.body?.cancel();
		if (hop === MAX_REDIRECTS) throw new HttpError(502, `${step.url} redirected more than ${MAX_REDIRECTS} times.`);
		const next = URL.parse(location, url);
		if (!next || (next.protocol !== "http:" && next.protocol !== "https:"))
			throw new HttpError(502, `${url.href} redirected to ${location}, which is not an http or https URL.`);
		// The fetch standard's redirect rules: 303, and 301 or 302 after a POST, continue as a GET without a body.
		const repost = (answer.status === 301 || answer.status === 302) && method === "POST";
		if ((answer.status === 303 && method !== "HEAD") || repost) {
			method = "GET";
			body = undefined;
			headers.delete("content-type");
		}
		if (next.origin !== url.origin) headers.delete("authorization");
		url = withoutTrailingDot(next);
	}
}

// `example.com.` and `example.com` are one host: check, pin and name it without the dot.
function withoutTrailingDot(url: URL): URL {
	url.hostname = url.hostname.replace(/\.$/, "");
	return url;
}

/**
 * One request, after checking every address of the host. A direct connection goes to the checked address, with the
 * host name kept for the Host header and the TLS certificate. Through a proxy the request names the host and the proxy
 * resolves it: its answer can differ from the one checked here, which leaves DNS rebinding open on proxied requests.
 */
async function connect(url: URL, init: BunFetchRequestInit, net: FetchNetwork): Promise<Response> {
	const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
	const addresses = isIP(host) ? [host] : await net.lookup(host);
	if (addresses.some(refused)) throw new HttpError(403, LOCAL_ADDRESS_REFUSAL);
	if (isIP(host)) return net.fetch(url.href, init);
	// Pinning through a proxy would make it connect to this machine's DNS answer, which can be wrong where only the
	// proxy resolves names correctly.
	const proxied = net.proxy(url, init);
	if (proxied) return net.fetch(url.href, proxied);
	const pinned = new URL(url);
	pinned.hostname = isIP(addresses[0]) === 6 ? `[${addresses[0]}]` : addresses[0];
	const headers = new Headers(init.headers);
	headers.set("host", url.host);
	return net.fetch(pinned.href, { ...init, headers, ...(url.protocol === "https:" && { tls: { serverName: host } }) });
}

// Unspecified and "this network", private, shared, loopback, link-local, IETF protocol assignments, benchmarking,
// multicast, and reserved with the broadcast address. 0.0.0.0/8 is wider than the unspecified address: no public host
// lives there.
const LOCAL_IPV4_RANGES: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];
const LOCAL_IPV4 = blockList("ipv4", LOCAL_IPV4_RANGES);
// IPv4-mapped and NAT64 addresses end in an IPv4 address: the local ones are the same ranges after the 96-bit prefix.
const EMBEDS_IPV4 = blockList("ipv6", [
	["::ffff:0:0", 96],
	["64:ff9b::", 96],
]);
const EMBEDS_LOCAL_IPV4 = blockList(
	"ipv6",
	LOCAL_IPV4_RANGES.flatMap(([base, prefix]) => [
		[`::ffff:${base}`, 96 + prefix],
		[`64:ff9b::${base}`, 96 + prefix],
	]),
);
const GLOBAL_UNICAST = blockList("ipv6", [["2000::", 3]]);
// Teredo and 6to4.
const TUNNELS = blockList("ipv6", [
	["2001::", 32],
	["2002::", 16],
]);

/**
 * Whether a download may not go to `address`: an IPv4 address in the local ranges, an IPv4-mapped or NAT64 address of
 * one, or any other IPv6 address outside global unicast or inside the Teredo and 6to4 tunnels to IPv4. NAT64 is judged
 * by its IPv4 address rather than blocked because on an IPv6-only network with DNS64 every IPv4-only site resolves to a
 * NAT64 address. An address BlockList cannot parse, such as one with a zone ID, is not global unicast and is refused.
 */
function refused(address: string): boolean {
	if (isIP(address) === 4) return LOCAL_IPV4.check(address, "ipv4");
	if (EMBEDS_IPV4.check(address, "ipv6")) return EMBEDS_LOCAL_IPV4.check(address, "ipv6");
	return !GLOBAL_UNICAST.check(address, "ipv6") || TUNNELS.check(address, "ipv6");
}

// One list per address family: a BlockList matches IPv4 addresses against IPv6 subnets that cover ::ffff:0:0/96.
function blockList(type: IPVersion, subnets: [string, number][]): BlockList {
	const list = new BlockList();
	for (const [base, prefix] of subnets) list.addSubnet(base, prefix, type);
	return list;
}

function retryable(retry: ReaderStep["retry"], status: number): boolean {
	if (retry === "rate-limit") return status === 429;
	return retry === "transient" && (status === 0 || status === 429 || status >= 500);
}

// The Reader asks for at most 50 MiB on every fetch step seen: pages, negotiation, llms.txt, site APIs and user-agent
// retries. Its binding leaves the field optional, so a step without one gets the same ceiling, never an unbounded body.
const READER_MAX_BYTES = 52_428_800;

async function capped(response: Response, maxBytes = READER_MAX_BYTES) {
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	// Leaving the loop early cancels the rest of the body.
	for await (const chunk of response.body ?? []) {
		if (size + chunk.length > maxBytes) {
			chunks.push(chunk.subarray(0, maxBytes - size));
			truncated = true;
			break;
		}
		chunks.push(chunk);
		size += chunk.length;
	}
	return { body: Buffer.concat(chunks), truncated };
}

async function finished(
	url: string,
	output: ReaderOutput | undefined,
	last: ReaderResponse | undefined,
): Promise<FetchedPage> {
	if (output?.kind === "page" && output.content?.trim())
		return {
			kind: "page",
			url: output.url,
			...(output.title && { title: output.title }),
			markdown: output.content,
			...(output.truncated && { truncated: true }),
		};
	if (output?.kind === "blob" && last?.body) {
		// The Reader marks only pages as truncated; a blob's bytes are the last response's.
		const cut = last.truncated ? { truncated: true as const } : {};
		if (output.mime === "application/pdf") {
			const pdf = await pdfToMarkdown(last.body).catch(() => undefined);
			if (pdf?.markdown.trim())
				return {
					kind: "page",
					url: output.url,
					...(pdf.title && { title: pdf.title }),
					markdown: pdf.markdown,
					...cut,
				};
		}
		return {
			kind: "blob",
			url: output.url,
			mime: output.mime ?? "application/octet-stream",
			...(output.extension && { extension: output.extension }),
			data: last.body.toString("base64"),
			...cut,
		};
	}
	const reasons = [output?.wall && `blocked by ${output.wall}`, ...(output?.notes ?? [])].filter(Boolean);
	throw new HttpError(502, `Could not read ${url}${reasons.length ? `: ${reasons.join("; ")}` : "."}`);
}
