import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { type BrokerAccount, BrokerClient } from "../src/extensions/accounts/client.ts";
import accountsExtension from "../src/extensions/accounts/index.ts";

const expired: BrokerAccount = {
	id: "subscription",
	key: "c3Vic2NyaXB0aW9u",
	provider: "claude",
	kind: "oauth",
	source: "file",
	status: "error",
	disabled: false,
	unavailable: true,
	quotaExceeded: false,
	modelCount: 0,
	lastError: { code: "login_required", message: "Sign in again" },
};

let directory: string;
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

async function setup(accounts: BrokerAccount[]) {
	directory = mkdtempSync(join(tmpdir(), "credne-renew-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", directory);
	vi.stubEnv("PI_OFFLINE", undefined);
	const client = BrokerClient.prototype;
	vi.spyOn(client, "connectExisting").mockResolvedValue({ url: "http://127.0.0.1", token: "test", pid: 1 });
	vi.spyOn(client, "listAccounts").mockResolvedValue(accounts);
	const models = vi.spyOn(client, "accountModels").mockResolvedValue([]);
	const login = vi.spyOn(client, "startLogin").mockResolvedValue({
		type: "acknowledge-risk",
		state: "test",
		warning: "Please confirm",
	});
	const cancel = vi.spyOn(client, "cancelLogin").mockResolvedValue(undefined);
	const runtime = createExtensionRuntime();
	const setModel = vi.spyOn(runtime, "setModel").mockResolvedValue(true);
	const extension = await loadExtensionFromFactory(
		accountsExtension,
		process.cwd(),
		createEventBus(),
		runtime,
		"builtin:accounts",
	);
	const confirm = vi.fn().mockResolvedValue(false);
	const refresh = vi.fn(async () => {});
	const ctx = {
		hasUI: true,
		isIdle: () => true,
		scopedModels: [],
		ui: { confirm, notify: vi.fn(), setStatus: vi.fn() },
		modelRegistry: { refresh },
	};
	const [start] = extension.handlers.get("session_start")!;
	async function open() {
		const calls = refresh.mock.calls.length;
		await start!({ type: "session_start", reason: "startup" }, ctx as never);
		await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(calls + 1));
	}
	return { open, ctx, confirm, login, cancel, models, setModel, extension };
}

describe("subscription renewal", () => {
	it("checks for a rejected subscription immediately after a failed turn", async () => {
		const accounts: BrokerAccount[] = [{ ...expired, lastError: undefined }];
		const { open, ctx, confirm, extension, models } = await setup(accounts);
		Object.assign(ctx, { model: { provider: "acct:subscription", id: "claude-sonnet-5" } });
		models.mockResolvedValue([{ id: "claude-sonnet-5", thinking: true }]);
		await open();
		expect(confirm).not.toHaveBeenCalled();
		accounts[0] = expired;
		const [end] = extension.handlers.get("agent_end")!;
		const [settle] = extension.handlers.get("agent_settled")!;
		await end!({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] } as never, ctx as never);
		await settle!({ type: "agent_settled", aborted: false }, ctx as never);
		await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
	});

	it("recovers a retired cached Astra on the same account after live discovery", async () => {
		const { open, ctx, models, setModel } = await setup([{ ...expired, provider: "codex", lastError: undefined }]);
		Object.assign(ctx, { model: { provider: "acct:subscription", id: "gpt-6.2-astra" } });
		models.mockResolvedValue(
			["gpt-6.9-astra", "gpt-6.10-astra", "gpt-7-astra-pro"].map((id) => ({ id, thinking: true })),
		);
		await open();
		expect(setModel).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "acct:subscription", id: "gpt-6.10-astra" }),
			{ persist: false },
		);
	});

	it("offers one renewal for a rejected login and still requires provider consent", async () => {
		const { open, confirm, login, cancel } = await setup([expired]);
		confirm.mockResolvedValueOnce(true);
		await open();
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("test"));
		expect(login).toHaveBeenCalledWith("claude", expired.key);
		await open();
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(login).toHaveBeenCalledTimes(1);
	});

	it("only offers login for enabled subscriptions in interactive sessions", async () => {
		const accounts: BrokerAccount[] = [
			{ ...expired, disabled: true },
			{ ...expired, id: "key", key: "a2V5", kind: "api-key" },
			{ ...expired, id: "busy", key: "YnVzeQ", lastError: { code: "timeout", message: "Timeout" } },
		];
		const { open, ctx, confirm } = await setup(accounts);
		await open();
		ctx.hasUI = false;
		accounts[0] = expired;
		await open();
		expect(confirm).not.toHaveBeenCalled();
	});
});
