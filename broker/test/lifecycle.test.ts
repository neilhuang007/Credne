import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { object } from "../src/wire.ts";
import { piBody, piHeaders } from "./fixtures.ts";

const homes: string[] = [];
const pids = new Set<number>();
afterEach(async () => {
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	pids.clear();
	for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
async function discovery(home: string, oldToken?: string) {
	const deadline = Date.now() + 20000;
	while (Date.now() < deadline) {
		try {
			const record = object(JSON.parse(await readFile(join(home, "broker.json"), "utf8")));
			if (
				typeof record.url === "string" &&
				typeof record.token === "string" &&
				typeof record.pid === "number" &&
				record.token !== oldToken
			) {
				const response = await fetch(`${record.url}/credne/v1/health`, {
					headers: { authorization: `Bearer ${record.token}` },
					signal: AbortSignal.timeout(1000),
				});
				await response.body?.cancel();
				if (response.ok) return { url: record.url, token: record.token, pid: record.pid };
			}
		} catch {}
		await Bun.sleep(50);
	}
	throw new Error("Daemon discovery did not become healthy.");
}

test("the daemon proxies Claude HTTPS and bare discovery fetches while keeping authenticated IPC local", async () => {
	const home = await mkdtemp(join(tmpdir(), "credne-proxy-"));
	homes.push(home);
	await writeFile(
		join(home, "config.yaml"),
		[
			"api-keys:",
			"  claude:",
			"    - base-url: https://claude.invalid",
			"      models: [{ name: claude-test }]",
			"      keys: [{ api-key: fixture }]",
		].join("\n"),
	);
	const requests: string[] = [];
	const proxy = createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", (data) => {
			requests.push(data.toString().split("\r\n")[0]);
			socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
		});
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	try {
		const address = proxy.address();
		if (!address || typeof address === "string") throw new Error("Missing proxy address");
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/proxy/i.test(key)));
		env.HTTP_PROXY = `http://127.0.0.1:${address.port}`;
		const child = Bun.spawn(
			[process.execPath, cli, "--home", home, "--anthropic-base-url", "http://discovery.invalid"],
			{
				env,
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		pids.add(child.pid);
		const state = await discovery(home);
		const post = (path: string, body: string) =>
			fetch(`${state.url}/credne/v1${path}`, {
				method: "POST",
				headers: piHeaders(state.token),
				body,
				signal: AbortSignal.timeout(5000),
			});
		const response = await post("/route/p.claude/pi/stream", piBody("anthropic/claude-test", "proxy"));
		for (let i = 0; i < 100 && !requests.length; i++) await Bun.sleep(20);
		await response.body?.cancel();
		await (
			await post("/api-keys", JSON.stringify({ provider: "claude", name: "test", key: "sk-ant-fixture" }))
		).text();
		expect(requests).toContain("CONNECT claude.invalid:443 HTTP/1.1");
		expect(requests).toContain("GET http://discovery.invalid/v1/models HTTP/1.1");
		expect(requests.some((line) => line.includes("127.0.0.1"))).toBe(false);
		await post("/shutdown", "{}");
		expect(await child.exited).toBe(0);
		pids.delete(child.pid);
	} finally {
		proxy.close();
	}
}, 30000);

test("concurrent processes share one pid/token/port, attach, and recover a crashed lock", async () => {
	const home = await mkdtemp(join(tmpdir(), "credne-processes-"));
	homes.push(home);
	const children = Array.from({ length: 3 }, () =>
		Bun.spawn([process.execPath, cli, "--home", home, "--idle-timeout", "0"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		}),
	);
	for (const child of children) pids.add(child.pid);
	const initial = await discovery(home);
	expect(children.filter((child) => child.pid === initial.pid)).toHaveLength(1);
	for (const child of children.filter((child) => child.pid !== initial.pid)) {
		expect(await child.exited).toBe(0);
		pids.delete(child.pid);
	}
	const attach = Bun.spawn([process.execPath, cli, "--home", home, "--idle-timeout", "0"], {
		stdout: "ignore",
		stderr: "pipe",
	});
	expect(await attach.exited).toBe(0);
	expect(await discovery(home)).toEqual(initial);
	process.kill(initial.pid, "SIGKILL");
	await children.find((child) => child.pid === initial.pid)!.exited;
	pids.delete(initial.pid);
	const replacement = Bun.spawn([process.execPath, cli, "--home", home, "--idle-timeout", "0"], {
		stdout: "ignore",
		stderr: "pipe",
	});
	pids.add(replacement.pid);
	const recovered = await discovery(home, initial.token);
	expect(recovered.pid).toBe(replacement.pid);
	expect(recovered.token).not.toBe(initial.token);
	const shutdown = await fetch(`${recovered.url}/credne/v1/shutdown`, {
		method: "POST",
		headers: { authorization: `Bearer ${recovered.token}` },
	});
	await shutdown.body?.cancel();
	expect(await replacement.exited).toBe(0);
	pids.delete(replacement.pid);
	expect(await Bun.file(join(home, "broker.json")).exists()).toBe(false);
}, 40000);

test.skipIf(process.platform === "win32")(
	"shared daemon outlives the launcher process",
	async () => {
		const home = await mkdtemp(join(tmpdir(), "credne-detached-"));
		homes.push(home);
		const script = `import {spawn} from 'node:child_process'; const child=spawn(${JSON.stringify(process.execPath)},${JSON.stringify([cli, "--home", home, "--idle-timeout", "0"])},{detached:true,stdio:'ignore'}); child.unref();`;
		const launcher = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" });
		expect(await launcher.exited).toBe(0);
		const record = await discovery(home);
		pids.add(record.pid);
		expect(record.pid).not.toBe(launcher.pid);
		const response = await fetch(`${record.url}/credne/v1/health`, {
			headers: { authorization: `Bearer ${record.token}` },
		});
		expect(response.ok).toBe(true);
		await response.body?.cancel();
		await fetch(`${record.url}/credne/v1/shutdown`, {
			method: "POST",
			headers: { authorization: `Bearer ${record.token}` },
		});
	},
	25000,
);
