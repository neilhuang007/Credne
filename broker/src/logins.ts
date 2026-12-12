import { randomBytes } from "node:crypto";
import { AuthStorage, isSameOAuthAccount, resolveCredentialIdentityKey } from "@oh-my-pi/pi-ai";
import { type Account, type Accounts, HttpError, publicAccount } from "./accounts.ts";
import { accountProvider, brokerProvider, unsupportedEnrollment } from "./providers.ts";
import { text, type WireObject } from "./wire.ts";

type StartResult = { kind: "ready" } | { kind: "warning"; warning: string } | { kind: "failed" };

interface Login {
	state: string;
	url: string;
	flow: "browser" | "device";
	instructions?: string;
	status: "wait" | "ok" | "error";
	error?: string;
	account?: Account;
	acceptRisk?: (answer: string) => void;
	authorization: Promise<StartResult>;
	cancel: () => void;
	callback: (value: string) => void;
	done?: Promise<void>;
}

export class Logins {
	readonly pending = new Map<string, Login>();
	constructor(private readonly accounts: Accounts) {}

	async start(input: WireObject, signal: AbortSignal): Promise<WireObject> {
		const id = text(input.provider)?.trim().toLowerCase();
		if (id === "claude-api-credits")
			throw new HttpError(400, "Claude Console sign-in is not supported. Add a Claude API key instead.");
		if (!id) throw new HttpError(400, "provider must be an OMP provider ID");
		const { native: nativeProvider, record: provider } = accountProvider(id, "oauth");
		const method = brokerProvider(nativeProvider)?.oauth;
		if (!method) throw new HttpError(400, unsupportedEnrollment(id, "oauth"));
		const target = input.accountKey === undefined ? undefined : this.accounts.get(text(input.accountKey) ?? "");
		if (target && (target.record.kind !== "oauth" || target.provider !== nativeProvider))
			throw new HttpError(400, "The selected account does not use this login method.");
		const state = randomBytes(24).toString("hex");
		const abort = new AbortController();
		// The grant belongs on disk only once it has passed identity and duplicate checks.
		const storage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
		const initial = Promise.withResolvers<StartResult>(),
			authorization = Promise.withResolvers<StartResult>(),
			manual = Promise.withResolvers<string>();
		void manual.promise.catch(() => {});
		const deadline = setTimeout(() => abort.abort(), 15 * 60 * 1000);
		abort.signal.addEventListener(
			"abort",
			() => {
				manual.reject(new Error("cancelled"));
				initial.resolve({ kind: "failed" });
				authorization.resolve({ kind: "failed" });
			},
			{ once: true },
		);
		const login: Login = {
			state,
			url: "",
			flow: method.flow,
			status: "wait",
			authorization: authorization.promise,
			cancel: () => abort.abort(),
			callback: (value) => {
				if (login.flow !== "browser") throw new HttpError(409, "Complete this device sign-in in the browser.");
				if (login.status !== "wait" || abort.signal.aborted || !login.url)
					throw new HttpError(409, "Login callback is not pending.");
				validateCallback(value, login.url);
				manual.resolve(value);
			},
		};
		this.pending.set(state, login);
		login.done = storage.oauth
			.login(nativeProvider, {
				signal: abort.signal,
				fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
				onAuth: (info) => {
					const url = new URL(info.url);
					if (url.protocol !== "https:" || url.username || url.password)
						throw new Error("Unexpected authorization URL.");
					login.url = url.href;
					if (method.flow === "device") login.instructions = info.instructions;
					initial.resolve({ kind: "ready" });
					authorization.resolve({ kind: "ready" });
				},
				onPrompt: (prompt) => {
					if (!prompt.riskAcknowledgement) {
						if (method.flow === "browser" && !prompt.secret && login.url) return manual.promise;
						throw new HttpError(400, "This sign-in requires a prompt that the broker does not support.");
					}
					abort.signal.throwIfAborted();
					const consent = Promise.withResolvers<string>();
					login.acceptRisk = consent.resolve;
					initial.resolve({ kind: "warning", warning: prompt.message });
					abort.signal.addEventListener("abort", () => consent.resolve("no"), { once: true });
					return consent.promise;
				},
				onManualCodeInput: method.flow === "browser" ? () => manual.promise : undefined,
			})
			.then(async (identity) => {
				abort.signal.throwIfAborted();
				const credential = storage.credentials.get(nativeProvider);
				if (!identity || !credential || credential.type !== "oauth") throw new Error("No OAuth credential.");
				await this.accounts.locked(async () => {
					abort.signal.throwIfAborted();
					let existing: Account | undefined;
					for (const account of this.accounts.accounts.values()) {
						if (
							account.provider !== nativeProvider ||
							account.record.kind !== "oauth" ||
							(target && target !== account)
						)
							continue;
						const prior = account.storage.credentials.get(nativeProvider);
						// A revoked grant has no active credential. OMP retains only its identity and disable reason.
						const disabled = prior
							? undefined
							: (await account.storage.credentials.listDisabled(nativeProvider))[0];
						const identity =
							prior?.type === "oauth"
								? prior
								: disabled && {
										...credential,
										email: disabled.email,
										accountId: disabled.accountId,
										orgId: disabled.orgId,
									};
						if (identity && isSameOAuthAccount(identity, credential)) {
							existing = account;
							break;
						}
					}
					if (target && !existing)
						throw new HttpError(
							409,
							"The login did not match the selected account. No credentials were changed.",
						);
					abort.signal.throwIfAborted();
					if (existing) {
						await existing.storage.credentials.set(nativeProvider, credential);
						existing.loginRejected = false;
						if (existing.lastStatus === 401) existing.lastStatus = undefined;
						existing.nextDiscovery = 0;
						if (target) {
							login.account = existing;
							login.status = "ok";
							return;
						}
						throw new HttpError(
							409,
							`${existing.record.email ?? existing.record.id} is already added. Its sign-in was renewed; no account was added.`,
						);
					}
					const identityId =
						provider === "codex"
							? (credential.accountId ?? credential.email)
							: resolveCredentialIdentityKey(nativeProvider, credential);
					if (!identityId)
						throw new HttpError(400, "The provider did not return an account identity. No account was added.");
					const accountId = `${provider}-${Buffer.from(identityId).toString("base64url")}.json`;
					if (this.accounts.accounts.has(accountId))
						throw new HttpError(409, "This account ID already exists. No credentials were changed.");
					login.account = await this.accounts.register(
						{
							id: accountId,
							provider,
							name: credential.email ?? credential.accountId ?? method.name,
							kind: "oauth",
							email: credential.email,
							plan: credential.orgName,
							createdAt: new Date().toISOString(),
						},
						credential,
					);
					await this.accounts.save();
					login.status = "ok";
				});
			})
			.catch((error) => {
				login.status = "error";
				login.error =
					error instanceof HttpError
						? error.message
						: abort.signal.aborted
							? "Sign-in cancelled or expired."
							: "Provider sign-in failed. Try again.";
				initial.resolve({ kind: "failed" });
				authorization.resolve({ kind: "failed" });
			})
			.finally(() => {
				clearTimeout(deadline);
				login.acceptRisk = undefined;
				login.url = "";
				login.instructions = undefined;
				storage.close();
			});
		try {
			return startResponse(login, await waitForLogin(login, initial.promise, signal));
		} catch (error) {
			await this.cancel(state);
			throw error;
		}
	}

	async acknowledge(state: string, answer: unknown, signal: AbortSignal): Promise<WireObject> {
		const login = this.get(state);
		if (login.status !== "wait" || !login.acceptRisk) throw new HttpError(409, "No login warning is pending.");
		if (answer !== "yes") throw new HttpError(400, 'Answer "yes" only after accepting the displayed risk.');
		const accept = login.acceptRisk;
		login.acceptRisk = undefined;
		accept(answer);
		return startResponse(login, await waitForLogin(login, login.authorization, signal));
	}

	get(state: string): Login {
		const login = this.pending.get(state);
		if (!login) throw new HttpError(404, "login not found");
		return login;
	}

	status(state: string): WireObject {
		const login = this.get(state);
		return {
			status: login.status,
			error: login.error,
			account: login.account ? publicAccount(login.account) : undefined,
		};
	}

	async cancel(state: string): Promise<void> {
		const login = this.get(state);
		login.cancel();
		await login.done;
		this.pending.delete(state);
	}

	async close(): Promise<void> {
		for (const login of this.pending.values()) login.cancel();
		await Promise.all([...this.pending.values()].map((login) => login.done));
	}
}

async function waitForLogin(login: Login, next: Promise<StartResult>, signal: AbortSignal): Promise<StartResult> {
	if (signal.aborted) login.cancel();
	signal.addEventListener("abort", login.cancel, { once: true });
	try {
		return await next;
	} finally {
		signal.removeEventListener("abort", login.cancel);
	}
}

function startResponse(login: Login, result: StartResult): WireObject {
	if (result.kind === "failed") throw new HttpError(502, login.error ?? "Provider sign-in could not start.");
	return {
		state: login.state,
		url: login.url,
		flow: login.flow,
		instructions: login.instructions,
		riskWarning: result.kind === "warning" ? result.warning : undefined,
	};
}

function validateCallback(value: string, authorizationUrl: string): void {
	let callback: URL;
	try {
		callback = new URL(value);
	} catch {
		throw new HttpError(400, "Expected the complete redirect URL from the browser.");
	}
	const authorize = new URL(authorizationUrl);
	const redirect = authorize.searchParams.get("redirect_uri");
	if (!redirect) throw new HttpError(400, "This login does not accept a redirect URL.");
	const expected = new URL(redirect);
	if (
		callback.origin !== expected.origin ||
		callback.pathname !== expected.pathname ||
		callback.searchParams.get("state") !== authorize.searchParams.get("state") ||
		!callback.searchParams.get("code")
	)
		throw new HttpError(400, "Login callback does not match this sign-in.");
}
