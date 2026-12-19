// The web_fetch route: the native Reader reads pages from a local server; nothing reaches the network.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBroker } from "../src/service.ts";
import { type FetchNetwork, fetchPage, LOCAL_ADDRESS_REFUSAL } from "../src/web-fetch.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const page = `<!doctype html><html><head><title>Local page</title></head><body>
<nav><a href="/">Home</a> <a href="/about">About</a></nav>
<main><article><h1>Heading</h1><p>First paragraph with <a href="/x">a link</a>.</p>
<p>Second paragraph mentions fs.glob here.</p></article></main>
<footer>Copyright footer</footer></body></html>`;

/** A one-page PDF whose only text is `text`, with a valid cross-reference table. */
function pdf(text: string): Uint8Array<ArrayBuffer> {
	const stream = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let out = "%PDF-1.4\n";
	const offsets = objects.map((body, index) => {
		const offset = out.length;
		out += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

// Documentation addresses (TEST-NET-3) stand in for public hosts; the injected fetch sends them to the local server.
const PUBLIC = { "docs.test": "203.0.113.10", "www.docs.test": "203.0.113.11" } as Record<string, string>;

/**
 * A local site reachable as `docs.test` and `www.docs.test`, with the requests it and the network saw. `names` adds
 * DNS answers; `proxy` names a proxy for every request, which the injected fetch records and then skips.
 */
function site(names: Record<string, string[]> = {}, proxy?: string) {
	const requests: { path: string; host: string }[] = [];
	const huge = { sent: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request): Promise<Response> {
			const { pathname } = new URL(request.url);
			const host = request.headers.get("host") ?? "";
			requests.push({ path: pathname, host });
			if (pathname === "/page")
				return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
			if (pathname === "/old") return Response.redirect(`http://www.${host}/page`, 301);
			if (pathname === "/to-metadata") return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
			if (pathname === "/to-intranet") return Response.redirect(`http://intranet.test:${server.port}/page`, 302);
			if (pathname === "/loop") return Response.redirect(`http://${host}/loop`, 302);
			if (pathname === "/paper.pdf")
				return new Response(pdf("Hello PDF world"), { headers: { "content-type": "application/pdf" } });
			if (pathname === "/data.bin")
				return new Response(new Uint8Array([0, 1, 2, 255]), {
					headers: { "content-type": "application/octet-stream" },
				});
			if (pathname === "/huge.bin") {
				// 64 MiB streamed on demand, counting what the broker pulled before it stopped reading.
				const chunk = new Uint8Array(1024 * 1024).fill(7);
				const body = new ReadableStream({
					pull(controller) {
						if (huge.sent >= HUGE_BYTES) return controller.close();
						controller.enqueue(chunk);
						huge.sent += chunk.length;
					},
				});
				return new Response(body, { headers: { "content-type": "application/octet-stream" } });
			}
			if (pathname === "/slow") await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
			return new Response("Not here", { status: 404, headers: { "content-type": "text/html" } });
		},
	});
	cleanup.push(async () => server.stop(true));
	const lookups: string[] = [];
	const connections: string[] = [];
	const network: FetchNetwork = {
		lookup: async (hostname) => {
			lookups.push(hostname);
			const addresses = names[hostname] ?? (PUBLIC[hostname] ? [PUBLIC[hostname]] : undefined);
			if (!addresses) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
			return addresses;
		},
		proxy: (_url, init) => (proxy ? { ...init, proxy } : undefined),
		fetch: (url, { proxy: via, ...init }) => {
			connections.push(via ? `${url} via ${via}` : url);
			const target = new URL(url);
			if (PUBLIC[target.hostname] || Object.values(PUBLIC).includes(target.hostname)) target.hostname = "127.0.0.1";
			return fetch(target.href, init);
		},
	};
	return {
		origin: `http://docs.test:${server.port}`,
		port: server.port,
		requests,
		lookups,
		connections,
		network,
		huge,
	};
}

const HUGE_BYTES = 64 * 1024 * 1024;
const READER_LIMIT = 52_428_800;

const read = (url: string, network: FetchNetwork, timeoutMs?: number) =>
	fetchPage(
		new Request("http://broker-test/fetch", { method: "POST", body: JSON.stringify({ url }) }),
		network,
		timeoutMs,
	);

describe("reading a page", () => {
	test("the Reader keeps the article, drops menus and footers, and makes links absolute", async () => {
		const { origin, network } = site();
		const body = await (await read(`${origin}/page`, network)).json();
		expect(body).toMatchObject({ kind: "page", url: `${origin}/page`, title: "Local page" });
		expect(body.markdown).toContain("# Heading");
		expect(body.markdown).toContain(`[a link](${origin}/x)`);
		expect(body.markdown).toContain("Second paragraph mentions fs.glob here.");
		expect(body.markdown).not.toContain("About");
		expect(body.markdown).not.toContain("Copyright footer");
	});

	test("the connection goes to the checked address and keeps the host name in the Host header", async () => {
		const { origin, port, network, connections, requests, lookups } = site();
		await read(`${origin}/page`, network);
		expect(lookups[0]).toBe("docs.test");
		expect(connections[0]).toBe(`http://203.0.113.10:${port}/page`);
		expect(requests[0]).toEqual({ path: "/page", host: `docs.test:${port}` });
	});

	test("through a proxy the request names the checked host and the proxy resolves it", async () => {
		const { origin, network, connections, lookups } = site({}, "http://proxy.test:3128");
		await read(`${origin}/page`, network);
		expect(lookups[0]).toBe("docs.test");
		expect(connections[0]).toBe(`${origin}/page via http://proxy.test:3128`);
	});

	test("a PDF becomes markdown and other binary content comes back as bytes with its MIME type", async () => {
		const { origin, network } = site();
		const paper = await (await read(`${origin}/paper.pdf`, network)).json();
		expect(paper).toMatchObject({ kind: "page", url: `${origin}/paper.pdf` });
		expect(paper.markdown).toContain("Hello PDF world");
		const blob = await (await read(`${origin}/data.bin`, network)).json();
		expect(blob).toEqual({
			kind: "blob",
			url: `${origin}/data.bin`,
			mime: "application/octet-stream",
			extension: ".bin",
			data: Buffer.from([0, 1, 2, 255]).toString("base64"),
		});
	});

	test("a body larger than the Reader's 50 MiB limit is cut there, marked truncated, and no longer read", async () => {
		const { origin, network, huge } = site();
		const blob = await (await read(`${origin}/huge.bin`, network)).json();
		expect(blob).toMatchObject({ kind: "blob", mime: "application/octet-stream", truncated: true });
		expect(Buffer.from(blob.data, "base64").length).toBe(READER_LIMIT);
		expect(huge.sent).toBeLessThan(HUGE_BYTES);
	});

	test("a failed read and a slow server are refused with the reason", async () => {
		const { origin, network } = site();
		const missing = read(`${origin}/missing`, network);
		await expect(missing).rejects.toThrow(`Could not read ${origin}/missing: Failed to fetch URL (HTTP 404)`);
		await expect(missing).rejects.toMatchObject({ status: 502 });
		const started = performance.now();
		await expect(read(`${origin}/slow`, network, 300)).rejects.toMatchObject({
			status: 504,
			message: `Fetching ${origin}/slow took longer than 0.3 seconds.`,
		});
		expect(performance.now() - started).toBeLessThan(5_000);
		await expect(read("file:///etc/passwd", network)).rejects.toMatchObject({ status: 400 });
	});
});

describe("redirects", () => {
	test("a public redirect to another public host is followed and the page reports its final URL", async () => {
		const { origin, port, network, requests, connections } = site();
		const body = await (await read(`${origin}/old`, network)).json();
		expect(body).toMatchObject({ kind: "page", url: `http://www.docs.test:${port}/page` });
		expect(requests.slice(0, 2)).toEqual([
			{ path: "/old", host: `docs.test:${port}` },
			{ path: "/page", host: `www.docs.test:${port}` },
		]);
		expect(connections.slice(0, 2)).toEqual([`http://203.0.113.10:${port}/old`, `http://203.0.113.11:${port}/page`]);
	});

	test("a redirect loop stops after 10 redirects", async () => {
		const { origin, network, requests } = site();
		await expect(read(`${origin}/loop`, network)).rejects.toMatchObject({
			status: 502,
			message: `${origin}/loop redirected more than 10 times.`,
		});
		expect(requests).toHaveLength(11);
	});
});

describe("local and private addresses", () => {
	const refused = { status: 403, message: LOCAL_ADDRESS_REFUSAL };

	test("the broker route refuses a literal loopback URL after the token check", async () => {
		const { port, requests } = site();
		const home = await mkdtemp(join(tmpdir(), "credne-broker-"));
		cleanup.push(() => rm(home, { recursive: true, force: true }));
		const broker = await startBroker({ home, idleTimeout: 0 });
		if (!broker) throw new Error("Fixture broker did not start");
		cleanup.push(() => broker.close());
		const post = (authorization: string) =>
			fetch(`${broker.state.url}/credne/v1/fetch`, {
				method: "POST",
				headers: { authorization, "content-type": "application/json" },
				body: JSON.stringify({ url: `http://127.0.0.1:${port}/page` }),
			});
		expect((await post("Bearer wrong")).status).toBe(401);
		const response = await post(`Bearer ${broker.state.token}`);
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: LOCAL_ADDRESS_REFUSAL });
		expect(requests).toHaveLength(0);
	});

	test("a private IPv4 address and an IPv4-mapped IPv6 loopback address are refused without a lookup", async () => {
		const { network, lookups, connections } = site();
		await expect(read("http://10.1.2.3/admin", network)).rejects.toMatchObject(refused);
		await expect(read("http://[::ffff:127.0.0.1]:8080/", network)).rejects.toMatchObject(refused);
		await expect(read("http://[fd00::5]/", network)).rejects.toMatchObject(refused);
		expect(lookups).toEqual([]);
		expect(connections).toEqual([]);
	});

	test("IPv4 multicast, reserved, benchmarking and protocol-assignment addresses are refused", async () => {
		const { network, connections } = site();
		for (const host of ["224.0.0.1", "240.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.0.1"])
			await expect(read(`http://${host}/`, network)).rejects.toMatchObject(refused);
		expect(connections).toEqual([]);
	});

	test("NAT64 addresses of local IPv4 addresses and IPv6 tunnel, multicast and site-local addresses are refused", async () => {
		const { network, connections } = site({ "nat64-intranet.test": ["64:ff9b::10.0.0.7"] });
		for (const host of [
			"[64:ff9b::127.0.0.1]",
			"[64:ff9b::192.168.1.20]",
			"[64:ff9b:1::203.0.113.10]",
			"[::127.0.0.1]",
			"[2002:7f00:1::]",
			"[2001:0:4136:e378:8000:63bf:3fff:fdd2]",
			"[ff02::1]",
			"[fec0::1]",
			"nat64-intranet.test",
		])
			await expect(read(`http://${host}/`, network)).rejects.toMatchObject(refused);
		expect(connections).toEqual([]);
	});

	test("NAT64 and IPv4-mapped addresses of public IPv4 addresses and a global IPv6 address are allowed", async () => {
		const { port, network } = site({ "nat64.test": ["64:ff9b::203.0.113.10"] });
		// The addresses stand in for public hosts: the connection is recorded, then sent to the local server.
		const connections: string[] = [];
		const routed: FetchNetwork = {
			...network,
			fetch: (url, init) => {
				connections.push(url);
				const target = new URL(url);
				target.hostname = "127.0.0.1";
				return fetch(target.href, init);
			},
		};
		for (const host of ["nat64.test", "[::ffff:203.0.113.10]", "[2001:db8::10]"])
			expect(await (await read(`http://${host}:${port}/page`, routed)).json()).toMatchObject({ kind: "page" });
		expect(connections).toEqual(
			expect.arrayContaining([
				`http://[64:ff9b::cb00:710a]:${port}/page`,
				`http://[::ffff:cb00:710a]:${port}/page`,
				`http://[2001:db8::10]:${port}/page`,
			]),
		);
	});

	test("a host name that resolves to a private address is refused, also when only one of its addresses is", async () => {
		const { network, connections } = site({
			"intranet.test": ["192.168.1.20"],
			"mixed.test": ["203.0.113.5", "10.0.0.7"],
		});
		await expect(read("http://intranet.test/", network)).rejects.toMatchObject(refused);
		await expect(read("https://MIXED.test./", network)).rejects.toMatchObject(refused);
		expect(connections).toEqual([]);
	});

	test("a public page that redirects to a private address is refused at the redirect", async () => {
		const { origin, port, network, requests, connections } = site({ "intranet.test": ["172.16.4.4"] });
		await expect(read(`${origin}/to-metadata`, network)).rejects.toMatchObject(refused);
		await expect(read(`${origin}/to-intranet`, network)).rejects.toMatchObject(refused);
		expect(requests.map(({ path }) => path)).toEqual(["/to-metadata", "/to-intranet"]);
		expect(connections).toEqual([
			`http://203.0.113.10:${port}/to-metadata`,
			`http://203.0.113.10:${port}/to-intranet`,
		]);
	});
});
