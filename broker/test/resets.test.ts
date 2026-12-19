// Exercise the broker's confirmation boundary with real OMP reset logic and isolated provider fixtures.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewSubscriptionReset, recordFailure, resetSubscriptionUsage } from "../src/accounts.ts";
import { startBroker } from "../src/service.ts";
import { object } from "../src/wire.ts";
import { accountKey, apiKey, fakeNetwork, fakeUpstream, harness, subscription } from "./fixtures.ts";

const soon = "2099-03-01T14:00:00.000Z";
const later = "2099-04-01T14:00:00.000Z";
const past = "2001-01-01T00:00:00.000Z";
const notFound = () => new Response(null, { status: 404 });

test("Codex previews never spend and only one confirmed POST can use the earliest available credit", async () => {
	const home = await mkdtemp(join(tmpdir(), "credne-reset-"));
	await mkdir(join(home, "auths"));
	const id = "codex-reset.json";
	await writeFile(
		join(home, "auths", id),
		JSON.stringify({
			type: "codex",
			account_id: "private-account",
			access_token: "private-access",
			refresh_token: "private-refresh",
			expired: later,
		}),
	);
	const consumed: unknown[] = [];
	const network = fakeNetwork(async (request) => {
		const path = new URL(request.url).pathname;
		if (path.endsWith("/rate-limit-reset-credits")) {
			return Response.json({
				available_count: 3,
				credits: [
					{ id: "private-spent", status: "redeemed", expires_at: soon },
					{ id: "private-expired", status: "expired", expires_at: past },
					{ id: "private-undated", status: "available" },
					{ id: "private-later", status: "available", expires_at: later },
					{ id: "private-soon", status: "available", expires_at: soon },
				],
			});
		}
		if (path.endsWith("/rate-limit-reset-credits/consume")) {
			consumed.push(await request.json());
			return Response.json({ code: "reset" });
		}
		return notFound();
	});
	const broker = await startBroker({ home, idleTimeout: 0 });
	if (!broker) throw new Error("Missing test broker");
	try {
		const headers = { authorization: `Bearer ${broker.state.token}` };
		const endpoint = `${broker.state.url}/credne/v1/accounts/${accountKey(id)}/usage/reset`;
		const preview = async () => object(await (await fetch(endpoint, { headers })).json());
		const post = (confirmation?: unknown) =>
			fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ confirmation }) });
		expect((await post()).status).toBe(409);
		const stale = await preview();
		const current = await preview();
		expect(current).toEqual({
			availableCount: 3,
			grants: [
				{ count: 1, expiresAt: soon, next: true },
				{ count: 1, expiresAt: later, next: false },
				{ count: 1, next: false },
			],
			confirmation: expect.any(String),
		});
		expect(JSON.stringify(current)).not.toContain("private-");
		expect((await post(stale.confirmation)).status).toBe(409);
		expect(consumed).toHaveLength(0);
		const responses = await Promise.all([post(current.confirmation), post(current.confirmation)]);
		expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
		expect(consumed).toEqual([expect.objectContaining({ credit_id: "private-soon", account_id: "private-account" })]);
	} finally {
		await broker.close();
		network.restore();
		await rm(home, { recursive: true, force: true });
	}
}, 20000);

test("Claude shows saved grants during cooldown and only spends the provider selected grant", async () => {
	let selected = "chosen";
	let cooldownUntil: string | undefined = later;
	const consumed: unknown[] = [];
	const upstream = fakeUpstream(({ path }) => {
		if (path === "/api/oauth/usage") {
			const grant = { clears: ["five_hour"], blocking: [], usable_now: true };
			return Response.json({
				cedar_ember: {
					eligible: true,
					next_grant_id: selected,
					cooldown_until: cooldownUntil,
					grants: [
						{ ...grant, id: "earlier", resets_left: 1, ends_at: soon },
						{ ...grant, id: "chosen", resets_left: 2, ends_at: later },
						{ ...grant, id: "expired", resets_left: 2, ends_at: past },
					],
				},
			});
		}
		return notFound();
	});
	const h = await harness(upstream.origin, async (request) => {
		if (new URL(request.url).pathname.endsWith("/reset_rate_limits")) {
			consumed.push(await request.json());
			return Response.json({ result: "reset" });
		}
		return notFound();
	});
	try {
		const signal = new AbortController().signal;
		const account = await h.add("sub", "claude", subscription("sk-ant-oat01-test"), ["claude-test"]);
		recordFailure(account, 429, "3600", true);
		const blocked = await previewSubscriptionReset(account, signal);
		expect(blocked).toMatchObject({ availableCount: 3, cooldownUntil: later });
		expect(blocked.confirmation).toBeUndefined();
		cooldownUntil = undefined;
		const preview = await previewSubscriptionReset(account, signal);
		expect(preview.grants).toEqual([
			{ count: 1, expiresAt: soon, next: false },
			{ count: 2, expiresAt: later, next: true },
		]);
		selected = "earlier";
		await expect(resetSubscriptionUsage(account, preview.confirmation, signal)).rejects.toThrow("changed");
		expect(account.cooldown).toBeGreaterThan(Date.now());
		expect(consumed).toHaveLength(0);
		selected = "chosen";
		const fresh = await previewSubscriptionReset(account, signal);
		await resetSubscriptionUsage(account, fresh.confirmation, signal);
		expect(consumed).toEqual([expect.objectContaining({ grant_id: "chosen" })]);
		expect(account.cooldown).toBe(0);
	} finally {
		await h.close();
		await upstream.server.stop(true);
	}
}, 20000);

test("the broker rejects disabled subscriptions and keys and distinguishes empty and failed lists", async () => {
	let fail = false;
	const h = await harness("http://127.0.0.1:1", () =>
		fail
			? new Response("private-provider-text", { status: 500 })
			: Response.json({ credits: [], available_count: 0 }),
	);
	try {
		const signal = new AbortController().signal;
		const key = await h.add("key", "claude-api", apiKey("test-key"), ["claude-test"]);
		const sub = await h.add("sub", "codex", subscription("test"), ["gpt-5.4"], { disabled: true });
		for (const account of [key, sub]) {
			await expect(previewSubscriptionReset(account, signal)).rejects.toThrow();
			await expect(resetSubscriptionUsage(account, "invalid", signal)).rejects.toThrow();
		}
		expect(h.external).toHaveLength(0);
		sub.record.disabled = false;
		const empty = await previewSubscriptionReset(sub, signal);
		expect(empty.availableCount).toBe(0);
		expect(empty.confirmation).toBeUndefined();
		fail = true;
		await expect(previewSubscriptionReset(sub, signal)).rejects.toThrow("Could not load saved usage resets");
	} finally {
		await h.close();
	}
}, 20000);
