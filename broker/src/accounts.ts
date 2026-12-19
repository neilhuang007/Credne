import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Api, type AuthCredential, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchTypeSafeModels } from "@oh-my-pi/pi-catalog/discovery/typesafe";
import { getBundledModels, getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import type { ProviderDescriptor } from "@oh-my-pi/pi-catalog/provider-models";
import { RATE_LIMIT_RETRY_MIN_MS } from "../../packages/ai/src/utils/retry.ts";
import { type AccountLimits, loadBrokerConfig } from "./config.ts";
import { discoverSubscriptionModels } from "./discovery.ts";
import { accountProvider, brokerProvider, unsupportedEnrollment, validateProviderKey } from "./providers.ts";
import { array, object, stringArray, text, type WireObject } from "./wire.ts";

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}
export const accountKey = (id: string): string => Buffer.from(id).toString("base64url");
export interface AccountRecord {
	id: string;
	provider?: string;
	name: string;
	kind: "api-key" | "oauth";
	email?: string;
	disabled?: boolean;
	models?: string[];
	createdAt: string;
	source?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	plan?: string;
}
export interface AccountModel extends Model<Api> {
	reasoningEfforts?: readonly string[];
}
export interface Account {
	record: AccountRecord;
	storage: AuthStorage;
	provider: string;
	family: string;
	models: AccountModel[];
	/** Models available through the account's System One route. */
	judges: Model<Api>[];
	cooldown: number;
	lastStatus?: number;
	subscriptionLimit?: boolean;
	/** In-memory counters, initialized by the first paced activity. */
	admission?: { sends: number; rateLimitEvents: number; waitMs: number };
	/** When the account's model list may be read from its provider again (epoch ms). */
	nextDiscovery: number;
	/** The model read in progress, shared by overlapping requests. */
	discovering?: Promise<void>;
	/** A final provider 401 after OMP has had a chance to refresh the subscription. */
	loginRejected?: boolean;
	/** Only the most recent preview can authorize one redemption, on this account and this grant. */
	resetOffer?: { confirmation: string; credentialId: number; creditId: string; expiresAt?: number };
}

/** How long the discovered list stands before the next model request reads it again. */
const DISCOVERY_INTERVAL_MS = 15 * 60_000;
/** How soon a failed model list read is retried. */
const DISCOVERY_RETRY_MS = 60_000;
export interface AccountOptions {
	home: string;
	anthropicBaseUrl: string;
	openaiBaseUrl: string;
	typesafeBaseUrl: string;
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}
async function readJson(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error("Cannot read broker account storage.");
	}
}
function parseRecord(value: WireObject): AccountRecord {
	if (
		typeof value.id !== "string" ||
		typeof value.name !== "string" ||
		(value.kind !== "api-key" && value.kind !== "oauth")
	)
		throw new Error("Invalid broker account storage.");
	return {
		id: value.id,
		name: value.name,
		kind: value.kind,
		provider: text(value.provider),
		email: text(value.email),
		disabled: value.disabled === true,
		models: stringArray(value.models),
		createdAt: text(value.createdAt) ?? new Date().toISOString(),
		source: text(value.source),
		baseUrl: text(value.baseUrl),
		plan: text(value.plan),
	};
}
export function normalizeName(value: unknown): string {
	const name =
		typeof value === "string"
			? value
					.trim()
					.toLowerCase()
					.replace(/[^a-z0-9._-]+/g, "-")
					.replace(/^[-.]+|[-.]+$/g, "")
			: "";
	if (!name || name.length > 48)
		throw new HttpError(400, "account name must have 1-48 letters, digits, dots, dashes or underscores");
	return name;
}
export function publicAccount(account: Account): Record<string, unknown> {
	const { record, admission } = account;
	const cooling = account.cooldown > Date.now();
	// OMP removes definitively revoked grants from the active pool, including across restarts.
	const needsLogin =
		record.kind === "oauth" &&
		!record.disabled &&
		(account.loginRejected || !account.storage.credentials.get(account.provider));
	return {
		id: record.id,
		key: accountKey(record.id),
		provider: record.provider,
		kind: record.kind,
		source: record.source ?? "broker",
		label: record.name,
		email: record.email,
		plan: record.plan,
		status: record.disabled ? "disabled" : cooling || needsLogin ? "error" : "active",
		disabled: record.disabled === true,
		unavailable: cooling,
		quotaExceeded:
			cooling &&
			(account.lastStatus === 402 ||
				(account.lastStatus === 429 && (!isChatSubscription(account) || account.subscriptionLimit === true))),
		quotaReason: cooling && account.subscriptionLimit ? "subscription_usage_limit" : undefined,
		retryAfter: cooling ? new Date(account.cooldown).toISOString() : undefined,
		lastError: needsLogin
			? { code: "login_required", message: "Sign in again to renew this account.", httpStatus: 401 }
			: account.lastStatus
				? { message: `Provider returned HTTP ${account.lastStatus}.`, httpStatus: account.lastStatus }
				: undefined,
		modelCount: listedModels(account).length,
		admission: admission && { ...admission, waitMs: Math.round(admission.waitMs) },
	};
}
export function isChatSubscription(account: Account): boolean {
	return (account.provider === "anthropic" || account.provider === "openai-codex") && account.record.kind === "oauth";
}

/** TypeSafe accounts answer System One classifier requests only; they never serve chat. */
export const classifierAccount = (account: Account): boolean => account.provider === "typesafe";

/** Statuses that bench an account until the provider's retry hint expires. */
export const cooldownStatuses: readonly number[] = [429, 402, 503];

/** Records a failed provider response and, for a cooldown status, benches the account until its retry hint. */
export function recordFailure(account: Account, status: number, retryAfter?: string, subscriptionLimit = false): void {
	account.subscriptionLimit = subscriptionLimit;
	account.lastStatus = status;
	if (!cooldownStatuses.includes(status)) return;
	const seconds = Number(retryAfter);
	const date = Date.parse(retryAfter ?? "");
	account.cooldown =
		Number.isFinite(seconds) && seconds > 0
			? Date.now() + seconds * 1000
			: Number.isFinite(date)
				? date
				: Date.now() + (status === 402 ? 3600000 : 60000);
	if (status === 429) account.cooldown = Math.max(account.cooldown, Date.now() + RATE_LIMIT_RETRY_MIN_MS);
}

function clearCooldown(account: Account): void {
	account.cooldown = 0;
	account.lastStatus = undefined;
	account.subscriptionLimit = false;
}

function requireResetSubscription(account: Account): void {
	if (!isChatSubscription(account)) throw new HttpError(400, "Saved resets require a Claude or ChatGPT subscription.");
	if (account.record.disabled) throw new HttpError(409, "Enable this account before using a saved reset.");
}

/** Preview saved balances without exposing provider ids, account details or the underlying usage report. */
export async function previewSubscriptionReset(account: Account, signal: AbortSignal) {
	requireResetSubscription(account);
	const { storage, provider } = account;
	const [status] = await storage.resets
		.list({
			provider,
			baseUrlResolver: () => account.models[0]?.baseUrl,
			signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
		})
		.catch(() => {
			signal.throwIfAborted();
			throw new HttpError(502, "Could not load saved usage resets from the provider.");
		});
	if (!status) throw new HttpError(409, "Sign in again with /accounts login before using a saved reset.");
	if (status.error) throw new HttpError(502, "Could not load saved usage resets from the provider.");
	const now = Date.now();
	const grants = status.credits.flatMap((credit) => {
		const count = credit.remainingCount ?? 1;
		const expiry = Date.parse(credit.expiresAt ?? "");
		if (count < 1 || expiry <= now || credit.status === "redeemed" || credit.status === "expired") return [];
		if (provider === "openai-codex" && (credit.status ?? "available") !== "available") return [];
		return [{ credit, count, expiry: Number.isFinite(expiry) ? expiry : undefined }];
	});
	grants.sort((a, b) => (a.expiry ?? Infinity) - (b.expiry ?? Infinity));
	// Claude selects the grant. Codex lets the caller choose, so spend the first one due to expire.
	const next =
		status.availableCount > 0 && status.eligible !== false
			? provider === "anthropic"
				? grants.find(({ credit }) => credit.id === status.nextCreditId && credit.usable)
				: grants[0]
			: undefined;
	account.resetOffer = next && {
		confirmation: randomUUID(),
		credentialId: status.credentialId,
		creditId: next.credit.id,
		expiresAt: next.expiry,
	};
	return {
		availableCount: status.availableCount,
		cooldownUntil: status.cooldownUntil,
		grants: grants.map((grant) => ({
			count: grant.count,
			expiresAt: grant.expiry === undefined ? undefined : new Date(grant.expiry).toISOString(),
			next: grant === next,
		})),
		confirmation: account.resetOffer?.confirmation,
	};
}

export async function resetSubscriptionUsage(
	account: Account,
	confirmation: unknown,
	signal: AbortSignal,
): Promise<void> {
	requireResetSubscription(account);
	const { storage, provider, resetOffer } = account;
	if (!resetOffer || resetOffer.confirmation !== confirmation || (resetOffer.expiresAt ?? Infinity) <= Date.now())
		throw new HttpError(409, "Run /reset to review and confirm the current saved reset.");
	// Consume confirmation before the first await so a duplicate POST cannot spend another reset.
	account.resetOffer = undefined;
	const result = await storage.resets
		.redeem({
			target: { provider, credentialId: resetOffer.credentialId, creditId: resetOffer.creditId },
			baseUrlResolver: () => account.models[0]?.baseUrl,
			signal,
		})
		.catch(() => {
			signal.throwIfAborted();
			throw new HttpError(502, "Could not confirm the reset. Check usage in /accounts before trying again.");
		});
	if (!result.ok) {
		switch (result.code) {
			case "no_credit":
				throw new HttpError(409, "No saved usage resets are available.");
			case "ineligible":
			case "cooldown":
				throw new HttpError(409, "This account is not eligible to use a saved reset right now.");
			case "nothing_to_reset":
				throw new HttpError(409, "The provider reports no usage limit to reset.");
			case "already_redeemed":
				throw new HttpError(409, "The saved usage reset has already been used.");
			case "offer_changed":
				throw new HttpError(409, "The saved reset changed. Run /reset to review it again.");
			case "account_unavailable":
			case "no_account":
				throw new HttpError(409, "Sign in again with /accounts login before using a saved reset.");
			case "credit_list_failed":
				throw new HttpError(502, "Could not load saved usage resets from the provider.");
			default:
				throw new HttpError(502, "Could not confirm the reset. Check usage in /accounts before trying again.");
		}
	}
	clearCooldown(account);
}

function listedModels(account: Account): AccountModel[] {
	return account.provider === "google" ? [...account.models, ...account.judges] : account.models;
}

export function publicModels(account: Account): Record<string, unknown>[] {
	return listedModels(account).map((model) => {
		const { input, output, cacheRead, cacheWrite } = getEffectiveTokenCost(model.cost);
		return {
			id: model.id,
			// The identity OMP resolves the model to. OMP replays signed thinking only for past assistant turns that
			// carry it, so callers send history under these values.
			provider: model.provider,
			api: model.api,
			displayName: model.name,
			kind:
				classifierAccount(account) || model.api === "google-decisions"
					? "classifier"
					: model.kind === "chat" || !model.kind
						? "chat"
						: undefined,
			contextLength: model.contextWindow,
			maxCompletionTokens: model.maxTokens,
			thinking: model.reasoningEfforts?.some((effort) => effort !== "none") ?? !!model.thinking,
			thinkingLevels: model.reasoningEfforts ?? model.thinking?.efforts,
			...(model.reasoningEfforts && { reasoningEfforts: model.reasoningEfforts }),
			inputModalities: model.input,
			cost: { input, output, cacheRead, cacheWrite },
		};
	});
}

/** A System One model the bundled catalog lacks; it takes images like the bundled Jev rows, and TypeSafe refuses what it cannot read. */
function typeSafeModel(id: string, baseUrl: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "typesafe",
		provider: "typesafe",
		baseUrl,
		kind: "judge",
		reasoning: false,
		input: ["text", "image"],
		supportsTools: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	});
}

const lunaId = "gpt-6-luna";

/**
 * Google chat discovery omits the bundled Decisions judges. OpenAI's judge shares the wire ID of
 * the chat model, so expose it only on keys listing that model and use the chat model's route.
 */
function accountJudges(record: AccountRecord, models: Model<Api>[]): Model<Api>[] {
	if (record.kind !== "api-key") return [];
	if (record.provider === "typesafe") return models;
	if (record.provider === "google") {
		return getBundledModels("google").filter((model) => model.kind === "judge" && model.api === "google-decisions");
	}
	if (record.provider !== "openai-api") return [];
	const chat = models.find((model) => model.id === lunaId);
	const judge = getBundledModels("openai").find((model) => model.id === `${lunaId}-decisions`);
	if (!chat || !judge) return [];
	return [{ ...judge, id: lunaId, baseUrl: chat.baseUrl, headers: chat.headers }];
}

/** The `/v1` root of an Anthropic or OpenAI endpoint, from a base URL given with or without it. */
function apiRoot(base: string): string {
	const root = base.replace(/\/+$/, "");
	return `${root}${root.endsWith("/v1") ? "" : "/v1"}`;
}

/** The model IDs a key's discovery returned, or the error its HTTP status explains when it returned none. */
function discoveredIds(models: readonly { id: string }[] | null | undefined, status: number | undefined): string[] {
	if (!models) {
		if (status === undefined) throw new HttpError(400, "Key validation failed or timed out.");
		throw new HttpError(
			400,
			status >= 400 ? `Key rejected (HTTP ${status}).` : "Provider returned invalid model data.",
		);
	}
	if (!models.length) throw new HttpError(400, "Key has no accessible models.");
	return models.map((model) => model.id);
}

/** Each store contains exactly one account. Provider retries cannot cross this boundary. */
export class Accounts {
	readonly accounts = new Map<string, Account>();
	readonly options: AccountOptions;
	readonly routing = { affinity: true, retries: 1, strategy: "round-robin" };
	private readonly metadataPath: string;
	private accountLimits: ReadonlyMap<string, AccountLimits> = new Map();
	private mutation: Promise<unknown> = Promise.resolve();
	constructor(options: AccountOptions) {
		this.options = options;
		this.metadataPath = join(options.home, "omp-accounts.json");
	}
	/** Returns the opt-in admission policy from the last loaded account configuration. */
	get limits(): ReadonlyMap<string, AccountLimits> {
		return this.accountLimits;
	}
	async locked<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.mutation.then(fn, fn);
		this.mutation = next.catch(() => {});
		return next;
	}
	async load(): Promise<void> {
		await mkdir(join(this.options.home, "credentials"), { recursive: true, mode: 0o700 });
		await chmod(join(this.options.home, "credentials"), 0o700);
		const config = await loadBrokerConfig(this.options.home);
		const metadata = await readJson(this.metadataPath);
		const migrating = metadata === undefined;
		const saved = object(migrating ? await readJson(join(this.options.home, "api-accounts.json")) : metadata);
		if (!migrating && (saved.version !== 2 || !Array.isArray(saved.accounts)))
			throw new Error("Invalid OMP broker account storage.");
		for (const raw of array(saved.accounts)) {
			const value = object(raw);
			// Console credits stay in the legacy store; OMP does not serve them.
			if (value.kind === "api-credits") continue;
			const record = parseRecord(value);
			record.provider ??= record.kind === "oauth" ? "codex" : "claude-api";
			const key = migrating && record.kind === "api-key" ? text(value.apiKey) : undefined;
			await this.register(record, key ? { type: "api_key", key } : undefined);
		}
		if (migrating) {
			await this.importLegacy();
			// An empty snapshot is authoritative too: later deletes must not revive legacy accounts.
			await this.save();
		}
		for (const { key, ...record } of config.accounts) {
			await this.register(
				{ ...record, kind: "api-key", source: "config", createdAt: new Date().toISOString() },
				{ type: "api_key", key },
			);
		}
		Object.assign(this.routing, config.routing);
		this.accountLimits = config.limits;
	}
	private async importLegacy(): Promise<void> {
		let names: string[];
		try {
			names = await readdir(join(this.options.home, "auths"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const name of names) {
			if (!name.endsWith(".json") || this.accounts.has(name)) continue;
			const data = object(await readJson(join(this.options.home, "auths", name)));
			const provider = data.type ?? data.provider;
			if (provider !== "codex" && provider !== "claude") continue;
			const access = data.access_token ?? object(data.tokens).access_token;
			const refresh = data.refresh_token ?? object(data.tokens).refresh_token;
			if (typeof access !== "string" || typeof refresh !== "string") continue;
			const expires =
				Date.parse(text(data.expired ?? data.expires_at) ?? "") ||
				(typeof data.expires === "number" ? data.expires : Date.now());
			const email = text(data.email),
				accountId = text(data.account_id),
				orgId = provider === "claude" ? text(data.organization_uuid) : accountId;
			await this.register(
				{
					id: name,
					provider,
					name: email ?? name,
					kind: "oauth",
					email,
					plan: text(data.plan_type),
					disabled: data.disabled === true,
					createdAt: new Date().toISOString(),
				},
				{ type: "oauth", access, refresh, expires, email, accountId, orgId },
			);
		}
	}
	async register(record: AccountRecord, credential?: AuthCredential): Promise<Account> {
		const { native: provider, family } = accountProvider(record.provider, record.kind);
		const upstream = brokerProvider(provider);
		if (!upstream?.[record.kind === "oauth" ? "oauth" : "key"])
			throw new HttpError(400, unsupportedEnrollment(provider, record.kind));
		const storage = await AuthStorage.create(join(this.options.home, "credentials", `${accountKey(record.id)}.db`), {
			defaultReservePct: 0,
		});
		if (credential) await storage.credentials.set(provider, credential);
		else await storage.credentials.reload();
		// A pasted key is a literal override, not an OMP login-issued subscription or environment reference.
		const current = storage.credentials.get(provider);
		if (current?.type === "api_key") storage.keys.setRuntime(provider, current.key);
		const bundled = new Map(upstream.models.map((model) => [model.id, model]));
		const ids = record.models?.length ? record.models : bundled.keys();
		const legacy = provider === "anthropic" || provider === "openai" || provider === "openai-codex";
		const known = legacy ? new Map(getBundledModels(provider).map((model) => [model.id, model])) : bundled;
		// Subscriptions start from the bundled list until the provider answers.
		const models = [...ids].flatMap((id) => {
			const base = known.get(id);
			// TypeSafe serves every model ID its account lists, including IDs the bundled catalog lacks.
			if (provider === "typesafe") {
				const baseUrl = this.options.typesafeBaseUrl;
				return [base ? { ...base, baseUrl } : typeSafeModel(id, baseUrl)];
			}
			// Only legacy configurable providers accept custom model IDs; keep known auxiliary APIs intact.
			if (!base && !legacy) return [];
			const model: Model<Api> = base
				? { ...base }
				: buildModel({
						id,
						name: id,
						api:
							provider === "anthropic"
								? "anthropic-messages"
								: provider === "openai-codex"
									? "openai-codex-responses"
									: "openai-responses",
						provider,
						baseUrl: upstream.models[0]!.baseUrl,
						reasoning: false,
						input: ["text", "image"],
						contextWindow: 200000,
						maxTokens: 16384,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					});
			return [this.routed(record, provider, model)];
		});
		const judges = accountJudges(record, models);
		const account: Account = { record, storage, provider, family, models, judges, cooldown: 0, nextDiscovery: 0 };
		this.accounts.get(record.id)?.storage.close();
		this.accounts.set(record.id, account);
		await this.protectFiles(record.id);
		return account;
	}
	/** Points a model the account serves at the account's endpoint and routing headers, as OMP will send it. */
	private routed(record: AccountRecord, provider: string, model: AccountModel): AccountModel {
		const legacy = provider === "anthropic" || provider === "openai" || provider === "openai-codex";
		model.provider = provider;
		model.preferWebsockets = false;
		if (record.kind === "oauth") return model;
		// OMP sends a model's headers with its requests; configured routing headers ride on the model.
		if (record.headers) model.headers = { ...model.headers, ...record.headers };
		if (record.baseUrl && record.provider === "codex" && record.source === "config") {
			// Legacy Codex API keys append /responses to the configured base, not /v1/responses.
			model.baseUrl = record.baseUrl;
		} else if (legacy && (record.baseUrl || provider === "anthropic" || provider === "openai")) {
			model.baseUrl = apiRoot(
				record.baseUrl ?? (provider === "anthropic" ? this.options.anthropicBaseUrl : this.options.openaiBaseUrl),
			);
		}
		return model;
	}
	/** Share one provider read per account. Explicit config lists and legacy proxy routes stay under user control. */
	refreshModels(account: Account): Promise<void> {
		const { record, provider } = account;
		if (
			record.disabled ||
			Date.now() < account.nextDiscovery ||
			(record.source === "config" && (record.models?.length || record.provider === "codex"))
		)
			return Promise.resolve();
		account.discovering ??= (async () => {
			try {
				const models =
					record.kind === "oauth"
						? await discoverSubscriptionModels(account)
						: await this.discoverKeyModels(account);
				account.nextDiscovery = Date.now() + (models?.length ? DISCOVERY_INTERVAL_MS : DISCOVERY_RETRY_MS);
				if (!models?.length || this.accounts.get(record.id) !== account || record.disabled) return;
				account.models = models.map((model) => this.routed(record, provider, model));
				account.judges = accountJudges(record, account.models);
				if (record.kind !== "api-key" || record.source === "config") return;
				const ids = account.models.map((model) => model.id);
				if (ids.length === record.models?.length && ids.every((id, index) => id === record.models?.[index])) return;
				await this.locked(async () => {
					record.models = ids;
					await this.save();
				});
			} catch {
				account.nextDiscovery = Date.now() + DISCOVERY_RETRY_MS;
			} finally {
				account.discovering = undefined;
			}
		})();
		return account.discovering;
	}
	/** Only use authenticated list endpoints. A provider's enrollment probe can be a paid inference. */
	private async discoverKeyModels(account: Account): Promise<Model<Api>[] | undefined> {
		const { provider, record, storage } = account;
		const upstream = brokerProvider(provider);
		const credential = storage.credentials.get(provider);
		if (!upstream?.key || credential?.type !== "api_key") return;
		const signal = AbortSignal.timeout(10_000);
		if (upstream.key.kind === "legacy")
			return this.listModels(record, provider, upstream.key.descriptor, credential.key, signal);
		if (upstream.key.kind === "classifier") {
			const ids = await this.listTypeSafeModels(credential.key, signal);
			const bundled = new Map(upstream.models.map((model) => [model.id, model]));
			const baseUrl = this.options.typesafeBaseUrl;
			return ids.map((id) => ({ ...(bundled.get(id) ?? typeSafeModel(id, baseUrl)), baseUrl }));
		}
		if (upstream.key.kind === "catalog") {
			const { ids } = await validateProviderKey(upstream, upstream.key, credential.key, signal);
			const listed = new Set(ids);
			return upstream.models.filter((model) => listed.has(model.id)).map((model) => ({ ...model }));
		}
	}
	private async protectFiles(id: string): Promise<void> {
		for (const suffix of ["", "-wal", "-shm"]) {
			try {
				await chmod(join(this.options.home, "credentials", `${accountKey(id)}.db${suffix}`), 0o600);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	get(key: string): Account {
		const account = [...this.accounts.values()].find((account) => accountKey(account.record.id) === key);
		if (!account) throw new HttpError(404, "account not found");
		return account;
	}
	async save(): Promise<void> {
		const records = [...this.accounts.values()]
			.filter((account) => account.record.source !== "config")
			.map((account) => account.record);
		await atomicJson(this.metadataPath, { version: 2, accounts: records });
	}
	duplicate(record: AccountRecord, key?: string): void {
		for (const existing of this.accounts.values()) {
			if (existing.record.id === record.id)
				throw new HttpError(409, `An API key account named ${record.name} already exists.`);
			const credential = existing.storage.credentials.get(existing.provider);
			if (key && credential?.type === "api_key" && credential.key === key)
				throw new HttpError(409, `This API key is already added as ${existing.record.name}.`);
		}
	}
	/** Lists an Anthropic or OpenAI key's chat models through OMP's authenticated catalog discovery, sorted. */
	private async listModels(
		record: AccountRecord,
		native: string,
		descriptor: ProviderDescriptor,
		key: string,
		signal: AbortSignal,
	): Promise<Model<Api>[]> {
		const baseUrl = apiRoot(
			record.baseUrl ?? (native === "anthropic" ? this.options.anthropicBaseUrl : this.options.openaiBaseUrl),
		);
		const origin = new URL(baseUrl).origin;
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
		const reply: { status?: number } = {};
		const rows = await descriptor
			.createModelManagerOptions({
				apiKey: key,
				baseUrl,
				fetch: async (input, init) => {
					const request = new Request(input, init);
					// Discovery also reads public reference data; only the provider itself may see the key.
					if (new URL(request.url).origin !== origin) throw new Error("Unexpected discovery endpoint.");
					const response = await fetch(request, {
						redirect: "error",
						signal: AbortSignal.any([request.signal, deadline]),
					});
					reply.status = response.status;
					return response;
				},
			})
			.fetchDynamicModels?.();
		// Discovery returns embedding, speech and judge models as chat rows; the catalog knows which they are.
		const catalog = new Map(getBundledModels(native).map((model) => [model.id, model]));
		const chat = rows?.filter((row) => (catalog.get(row.id)?.kind ?? row.kind ?? "chat") === "chat");
		const specs = new Map(chat?.map((row) => [row.id, row]));
		return [...new Set(discoveredIds(chat, reply.status))].sort().map((id) => ({
			...(catalog.get(id) ?? buildModel(specs.get(id)!)),
		}));
	}
	/** Lists a TypeSafe key's models through OMP's authenticated discovery, in the order TypeSafe reports them. */
	async listTypeSafeModels(key: string, signal: AbortSignal): Promise<string[]> {
		const reply: { status?: number } = {};
		const models = await fetchTypeSafeModels({
			apiKey: key,
			baseUrl: this.options.typesafeBaseUrl,
			signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
			fetch: async (input, init) => {
				const response = await fetch(input, { ...init, redirect: "error" });
				reply.status = response.status;
				return response;
			},
		});
		return discoveredIds(models, reply.status);
	}
	async addKey(input: WireObject, signal: AbortSignal): Promise<Account> {
		const id = input.provider === undefined ? "anthropic" : text(input.provider)?.trim().toLowerCase();
		if (id === undefined) throw new HttpError(400, "provider must be an OMP provider ID");
		const { native, record: provider } = accountProvider(id, "api-key");
		const upstream = provider === "codex" ? undefined : brokerProvider(native);
		if (!upstream?.key) throw new HttpError(400, unsupportedEnrollment(id, "api-key"));
		const name = normalizeName(input.name);
		let key = text(input.key)?.trim() ?? "";
		if (!key) throw new HttpError(400, "name and key are required");
		const record: AccountRecord = {
			id: `${provider}-key-${name}`,
			provider,
			name,
			kind: "api-key",
			createdAt: new Date().toISOString(),
		};
		this.duplicate(record, key);
		let discovered: Model<Api>[] | undefined;
		if (upstream.key.kind === "legacy") {
			discovered = await this.listModels(record, native, upstream.key.descriptor, key, signal);
			record.models = discovered.map((model) => model.id);
		} else if (upstream.key.kind === "classifier") record.models = await this.listTypeSafeModels(key, signal);
		else {
			try {
				const validated = await validateProviderKey(upstream, upstream.key, key, signal);
				key = validated.key;
				record.models = validated.ids;
			} catch {
				signal.throwIfAborted();
				throw new HttpError(
					400,
					"Provider did not verify this key for chat. Check the key, access, and provider availability.",
				);
			}
		}
		return this.locked(async () => {
			signal.throwIfAborted();
			this.duplicate(record, key);
			const account = await this.register(record, { type: "api_key", key });
			if (discovered) {
				account.models = discovered.map((model) => this.routed(record, native, model));
				account.judges = accountJudges(record, account.models);
			}
			account.nextDiscovery = Date.now() + DISCOVERY_INTERVAL_MS;
			await this.save();
			return account;
		});
	}
	async mutate(account: Account, action: string): Promise<void> {
		await this.locked(async () => {
			if (action === "reset") {
				clearCooldown(account);
				for (const row of account.storage.credentials.list()) account.storage.blocks.deleteAll(row.id);
				return;
			}
			if (account.record.source === "config")
				throw new HttpError(409, "API-key accounts are managed in the broker config.yaml");
			if (action === "delete") {
				await account.storage.credentials.remove(account.provider);
				this.accounts.delete(account.record.id);
				account.storage.close();
			} else account.record.disabled = action === "disable";
			await this.save();
		});
	}
	close(): void {
		for (const account of this.accounts.values()) account.storage.close();
	}
}
export async function boundedText(response: Response, limit: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			size += next.value.byteLength;
			if (size > limit) {
				void reader.cancel().catch(() => {});
				throw new HttpError(502, "Provider response exceeded the size limit.");
			}
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, size).toString("utf8");
}
