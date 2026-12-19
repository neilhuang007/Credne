import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBuiltinClassifierModel } from "@earendil-works/pi-ai/providers/all";
import { expect, it } from "vitest";
import { BROKER_PLACEHOLDER_URL, readCatalog } from "../src/extensions/accounts/catalog.ts";

it("restores current Jev prices to cached TypeSafe accounts and pools before broker sync", () => {
	const dir = mkdtempSync(join(tmpdir(), "credne-classifier-pricing-"));
	try {
		const path = join(dir, "catalog.json");
		const jev = getBuiltinClassifierModel("typesafe", "jev-latest");
		const old = {
			...jev,
			provider: "acct:ts",
			baseUrl: BROKER_PLACEHOLDER_URL,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const cached = [old, { ...old, id: "jev-1.14.0", name: "Pinned Jev" }];
		const luna = {
			...getBuiltinClassifierModel("openai", "gpt-6-luna"),
			api: "typesafe-system-one",
			provider: "acct:other",
			baseUrl: BROKER_PLACEHOLDER_URL,
		};
		const defaults = { kind: "api-key", disabled: false, models: [] };
		const accounts = [
			{ ...defaults, id: "ts", key: "one", provider: "typesafe", classifiers: cached },
			{ ...defaults, id: "other", key: "two", provider: "openai-api", classifiers: [luna] },
			{ ...defaults, id: "legacy", key: "three", provider: "typesafe" },
		];
		writeFileSync(path, JSON.stringify({ version: 3, accounts, pools: [] }));

		const catalog = readCatalog(path);
		expect(jev.cost.input).toBeGreaterThan(0);
		const updated = cached.map((model) => ({ ...model, cost: jev.cost }));
		expect(catalog.accounts[0]?.classifiers).toEqual(updated);
		expect(catalog.pools.find((pool) => pool.name === "typesafe")?.classifiers).toEqual(
			updated.map((model) => ({ ...model, provider: "pool:typesafe" })),
		);
		expect(catalog.accounts[1]?.classifiers).toEqual([luna]);
		expect(catalog.accounts[2]?.classifiers).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
