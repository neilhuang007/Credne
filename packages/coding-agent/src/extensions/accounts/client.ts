import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ModelCostRates } from "@earendil-works/pi-ai";
import { MODEL_THINKING_LEVEL_PATTERN } from "@earendil-works/pi-ai/providers/model-schema";
import { Agent, fetch as directFetch, type RequestInit, type Response } from "undici";

/** Discovery record the broker writes to `<home>/broker.json` once it serves requests. */
export interface BrokerConnection {
	url: string;
	token: string;
	pid: number;
}

/** How an account authenticates. `api-credits` is a retired kind that can appear in older catalogs. */
export type BrokerAccountKind = BrokerAuthMethod | "api-credits";

export type BrokerAuthMethod = "api-key" | "oauth";

/** Enrollment methods the broker can complete for this upstream provider. */
export interface BrokerProvider {
	id: string;
	name: string;
	authMethods: BrokerAuthMethod[];
}

/** One account as the broker reports it. Never contains credentials. */
export interface BrokerAccount {
	id: string;
	/** base64url account id used in broker URLs. */
	key: string;
	/** Broker provider key: "claude", "claude-api", "codex", ... */
	provider: string;
	kind: BrokerAccountKind;
	source: string;
	label?: string;
	email?: string;
	plan?: string;
	status: string;
	statusMessage?: string;
	disabled: boolean;
	unavailable: boolean;
	quotaExceeded: boolean;
	quotaReason?: string;
	retryAfter?: string;
	lastError?: { code?: string; message: string; httpStatus?: number };
	modelCount: number;
}

export interface BrokerQuotaWindow {
	label: string;
	usedPercent: number;
	resetAt?: string;
	durationMs?: number;
	fetchedAt?: number;
	recentPercentPerHour?: number;
}

interface QuotaSample {
	at: number;
	percent: number;
}

export interface BrokerCredit {
	label: string;
	amount?: number;
	unit: string;
	unlimited: boolean;
}

export type BrokerUsage =
	| { status: "available"; windows: BrokerQuotaWindow[]; credits: BrokerCredit[] }
	| { status: "unavailable" | "unsupported"; reason: string; windows: []; credits: [] };

/** A live balance with a confirmation only when the broker can spend a specific reset. */
export interface BrokerResetPreview {
	availableCount: number;
	grants: { count: number; expiresAt?: string; next: boolean }[];
	cooldownUntil?: string;
	confirmation?: string;
}

/** A model an account or pool can serve, as reported by the broker. */
export interface BrokerModel {
	id: string;
	/** The broker identifies a chat or classifier model from discovery or its bundled catalog. */
	kind?: "chat" | "classifier";
	displayName?: string;
	/** oh-my-pi's provider for the model on this account (`anthropic`, `openai-codex`, `openai`). */
	provider?: string;
	/** oh-my-pi's API for the model on this account (`anthropic-messages`, `openai-codex-responses`, `openai-responses`). */
	api?: string;
	contextLength?: number;
	maxCompletionTokens?: number;
	thinking: boolean;
	thinkingLevels?: string[];
	/** Raw Codex effort IDs in provider order, present only for live discovery. */
	reasoningEfforts?: string[];
	inputModalities?: string[];
	cost?: ModelCostRates;
}

export interface BrokerLoginAuthorization {
	type: "browser" | "device";
	state: string;
	url: string;
	userCode?: string;
	instructions?: string;
}

export type BrokerLogin = BrokerLoginAuthorization | { type: "acknowledge-risk"; state: string; warning: string };

export interface BrokerLoginStatus {
	status: "wait" | "ok" | "error";
	error?: string;
	account?: BrokerAccount;
}

/** A pinned account or a provider pool. */
export type BrokerTarget = { type: "account"; key: string } | { type: "pool"; name: string };

export class BrokerError extends Error {
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.name = "BrokerError";
		this.status = status;
	}
}

export interface BrokerClientOptions {
	/** Broker home: credentials, config and the discovery file. */
	home: string;
	/** Locates the broker executable; undefined when it is not installed. */
	locateBinary: () => string | undefined;
	/** Extra broker arguments, for example an idle timeout. */
	args?: readonly string[];
}

/** How long a successful health check is trusted before the next request checks again. */
const HEALTH_TTL_MS = 15_000;
const HEALTH_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 20_000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

let brokerDispatcher: Agent | undefined;

export function fetchBroker(url: string, options: RequestInit): Promise<Response> {
	brokerDispatcher ??= new Agent();
	return directFetch(url, { ...options, dispatcher: brokerDispatcher, redirect: "error" });
}

/**
 * Client for the shared account broker. Every harness process uses the same broker; the first
 * request that finds none running starts it detached, so it outlives the process that started it.
 */
export class BrokerClient {
	readonly home: string;
	private readonly locateBinary: () => string | undefined;
	private readonly args: readonly string[];
	private connection: BrokerConnection | undefined;
	private checkedAt = 0;
	private connecting: Promise<BrokerConnection> | undefined;
	private readonly quotaHistory = new Map<string, Map<string, QuotaSample[]>>();

	constructor(options: BrokerClientOptions) {
		this.home = options.home;
		this.locateBinary = options.locateBinary;
		this.args = options.args ?? [];
	}

	/** Connection to the running broker, starting one when none answers. */
	connect(signal?: AbortSignal): Promise<BrokerConnection> {
		if (this.connection && Date.now() - this.checkedAt < HEALTH_TTL_MS) return Promise.resolve(this.connection);
		this.connecting ??= this.establish(signal).finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	/** Connection to an already running broker; never starts one. */
	async connectExisting(signal?: AbortSignal): Promise<BrokerConnection | undefined> {
		if (this.connection && Date.now() - this.checkedAt < HEALTH_TTL_MS) return this.connection;
		const discovered = this.readDiscovery();
		if (!discovered) return undefined;
		if (!(await this.healthy(discovered, signal))) {
			// A stalled daemon still owns its credentials; only a dead process can be replaced.
			try {
				process.kill(discovered.pid, 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
				throw error;
			}
			throw new BrokerError(
				`Account daemon PID ${discovered.pid} is still running but not responding. Stop it before starting another daemon.`,
			);
		}
		this.remember(discovered);
		return discovered;
	}

	/**
	 * Base URL of a target. Chat appends `/pi/stream` (oh-my-pi's pi-native protocol) and classifiers append
	 * `/systemone`, so one pool can mix Claude and GPT models: oh-my-pi speaks each provider's wire.
	 */
	routeBaseUrl(connection: BrokerConnection, target: BrokerTarget): string {
		const segment = target.type === "account" ? `a.${target.key}` : `p.${encodeURIComponent(target.name)}`;
		return `${connection.url}/credne/v1/route/${segment}`;
	}

	async listProviders(signal?: AbortSignal): Promise<BrokerProvider[]> {
		return parseProviders(field(await this.request("GET", "/providers", undefined, signal), "providers"));
	}

	async listAccounts(signal?: AbortSignal): Promise<BrokerAccount[]> {
		const data = await this.request("GET", "/accounts", undefined, signal);
		return parseAccounts(field(data, "accounts"));
	}

	async accountModels(key: string, signal?: AbortSignal): Promise<BrokerModel[]> {
		return parseModels(field(await this.request("GET", `/accounts/${key}/models`, undefined, signal), "models"));
	}

	async accountUsage(key: string, signal?: AbortSignal): Promise<BrokerUsage> {
		return this.readUsage(key, await this.connect(signal), signal);
	}

	/** Read subscription usage without starting the daemon for a passive display. */
	async accountUsageIfRunning(key: string, signal: AbortSignal): Promise<BrokerUsage | undefined> {
		const connection = await this.connectExisting(signal);
		if (connection) return this.readUsage(key, connection, signal);
	}

	private async readUsage(key: string, connection: BrokerConnection, signal?: AbortSignal): Promise<BrokerUsage> {
		const path = `/accounts/${encodeURIComponent(key)}/usage`;
		const usage = parseUsage(await this.requestConnected(connection, "GET", path, undefined, signal));
		if (usage.status !== "available" || signal?.aborted) return usage;
		const history = this.quotaHistory.get(key);
		const current = new Map<string, QuotaSample[]>();
		const now = Date.now();
		for (const window of usage.windows) {
			const { resetAt, usedPercent: percent } = window;
			if (!resetAt || Date.parse(resetAt) <= now) continue;
			const at = window.fetchedAt ?? now;
			const id = `${window.label}\0${resetAt}`;
			const samples = history?.get(id) ?? [];
			current.set(id, samples);
			const latest = samples.at(-1);
			if (at > now || (latest && at < latest.at)) continue;
			if (latest && percent < latest.percent) samples.length = 0;
			while (samples.length && at - samples[0].at > 3_600_000) samples.shift();
			const first = samples[0];
			if (first && at - first.at >= 5 * 60_000 && percent > first.percent) {
				window.recentPercentPerHour = ((percent - first.percent) * 3_600_000) / (at - first.at);
			}
			if (!samples.length || (latest && at - latest.at >= 60_000)) samples.push({ at, percent });
		}
		this.quotaHistory.set(key, current);
		return usage;
	}

	async setDisabled(key: string, disabled: boolean): Promise<void> {
		await this.request("POST", `/accounts/${key}/${disabled ? "disable" : "enable"}`);
	}

	async previewSubscriptionReset(key: string, signal?: AbortSignal): Promise<BrokerResetPreview> {
		return parseResetPreview(
			await this.request("GET", `/accounts/${encodeURIComponent(key)}/usage/reset`, undefined, signal),
		);
	}

	async resetSubscriptionUsage(key: string, confirmation: string): Promise<void> {
		await this.request("POST", `/accounts/${encodeURIComponent(key)}/usage/reset`, { confirmation });
	}

	async resetCooldown(key: string): Promise<void> {
		await this.request("POST", `/accounts/${key}/reset`);
	}

	async removeAccount(key: string): Promise<void> {
		await this.request("DELETE", `/accounts/${key}`);
		this.quotaHistory.delete(key);
	}

	/** Add an API key on its official provider route after validating its model access. */
	async addApiKey(name: string, key: string, provider = "claude"): Promise<BrokerAccount | undefined> {
		const account = field(await this.request("POST", "/api-keys", { provider, name, key }), "account");
		return account === undefined ? undefined : parseAccounts([account])[0];
	}

	/** Start a broker login; it may pause until the user accepts a provider warning. */
	async startLogin(provider: string, accountKey?: string): Promise<BrokerLogin> {
		const data = await this.request("POST", "/logins", { provider, accountKey });
		const state = optionalString(data, "state");
		if (!state) throw new BrokerError("Broker returned no login state");
		const warning = optionalString(data, "riskWarning");
		try {
			return warning ? { type: "acknowledge-risk", state, warning } : parseLoginAuthorization(data, state);
		} catch (error) {
			await this.cancelLogin(state).catch(() => {});
			throw error;
		}
	}

	/** Resume a pending login only after the user explicitly accepts the warning. */
	async acknowledgeLoginRisk(state: string): Promise<BrokerLoginAuthorization> {
		const data = await this.request("POST", `/logins/${encodeURIComponent(state)}/acknowledge`, { answer: "yes" });
		if (field(data, "state") !== state) throw new BrokerError("Broker returned a mismatched login state");
		return parseLoginAuthorization(data, state);
	}

	async loginStatus(state: string, signal?: AbortSignal): Promise<BrokerLoginStatus> {
		const data = await this.request("GET", `/logins/${encodeURIComponent(state)}`, undefined, signal);
		const status = field(data, "status");
		const account = field(data, "account");
		return {
			status: status === "ok" || status === "error" ? status : "wait",
			error: optionalString(data, "error"),
			account: account === undefined ? undefined : parseAccounts([account])[0],
		};
	}

	async submitLoginCallback(state: string, redirectUrl: string): Promise<void> {
		await this.request("POST", `/logins/${encodeURIComponent(state)}/callback`, { redirectUrl });
	}

	async cancelLogin(state: string): Promise<void> {
		await this.request("DELETE", `/logins/${encodeURIComponent(state)}`);
	}

	/** Stop the broker for every harness process. The next request starts a new one. */
	async shutdown(): Promise<void> {
		const connection = this.readDiscovery();
		if (!connection) return;
		await fetchBroker(`${connection.url}/credne/v1/shutdown`, {
			method: "POST",
			headers: { authorization: `Bearer ${connection.token}` },
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
		});
		this.connection = undefined;
	}

	private async request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
		return this.requestConnected(await this.connect(signal), method, path, body, signal);
	}

	private async requestConnected(
		connection: BrokerConnection,
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
	): Promise<unknown> {
		let response: Response;
		try {
			response = await fetchBroker(`${connection.url}/credne/v1${path}`, {
				method,
				headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal,
			});
		} catch (error) {
			// The broker may have stopped (idle timeout, crash); the next call re-discovers or restarts it.
			this.connection = undefined;
			throw new BrokerError(`Account broker unreachable: ${error instanceof Error ? error.message : String(error)}`);
		}
		const text = await response.text();
		let data: unknown;
		try {
			data = text ? JSON.parse(text) : {};
		} catch {
			throw new BrokerError(`Account broker returned invalid JSON (HTTP ${response.status})`, response.status);
		}
		if (!response.ok) {
			const message = optionalString(data, "error") ?? `HTTP ${response.status}`;
			throw new BrokerError(`Account broker: ${message}`, response.status);
		}
		return data;
	}

	private async establish(signal?: AbortSignal): Promise<BrokerConnection> {
		const existing = await this.connectExisting(signal);
		if (existing) return existing;
		const binary = this.locateBinary();
		if (!binary) {
			throw new BrokerError(
				"Account broker not installed. Build broker/ with Bun and place credne-broker on PATH, in the pi bin directory, or set PI_ACCOUNTS_BROKER.",
			);
		}
		const stale = this.readDiscovery();
		const exited = this.spawnBroker(binary);
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (Date.now() < deadline) {
			signal?.throwIfAborted();
			const exit = exited.value;
			const discovered = this.readDiscovery();
			// Exit code 0 means another broker holds the lock: its record, new or not, is the one to use.
			const current = discovered && (discovered.token !== stale?.token || exit === 0);
			if (current && (await this.healthy(discovered, signal))) {
				this.remember(discovered);
				return discovered;
			}
			if (exit !== undefined && exit !== 0) {
				throw new BrokerError(
					`Account broker failed to start (exit ${exit}). See ${join(this.home, "broker.log")}`,
				);
			}
			await sleep(100, signal);
		}
		throw new BrokerError(`Account broker did not start within ${START_TIMEOUT_MS / 1000}s`);
	}

	private spawnBroker(binary: string): { value: number | undefined } {
		mkdirSync(this.home, { recursive: true, mode: 0o700 });
		const logPath = join(this.home, "broker.log");
		// Append: a concurrent start must not truncate the log of the broker that wins the lock.
		if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) {
			renameSync(logPath, `${logPath}.1`);
		}
		const log = openSync(logPath, "a", 0o600);
		const exited: { value: number | undefined } = { value: undefined };
		try {
			const child = spawn(binary, ["--home", this.home, ...this.args], {
				detached: true,
				stdio: ["ignore", log, log],
				windowsHide: true,
			});
			child.on("error", () => {
				exited.value = -1;
			});
			child.on("exit", (code) => {
				exited.value = code ?? -1;
			});
			child.unref();
		} finally {
			closeSync(log);
		}
		return exited;
	}

	private readDiscovery(): BrokerConnection | undefined {
		let data: unknown;
		try {
			data = JSON.parse(readFileSync(join(this.home, "broker.json"), "utf8"));
		} catch {
			return undefined;
		}
		const url = field(data, "url");
		const token = field(data, "token");
		const pid = field(data, "pid");
		// Only a loopback URL may receive the broker token.
		if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) return undefined;
		if (typeof token !== "string" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
			return undefined;
		}
		return { url, token, pid };
	}

	private async healthy(connection: BrokerConnection, signal?: AbortSignal): Promise<boolean> {
		let data: unknown;
		try {
			const response = await fetchBroker(`${connection.url}/credne/v1/health`, {
				headers: { authorization: `Bearer ${connection.token}` },
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)])
					: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
			});
			if (!response.ok) {
				await response.body?.cancel();
				return false;
			}
			data = await response.json();
		} catch {
			return false;
		}
		if (field(data, "backend") !== "oh-my-pi") {
			throw new BrokerError(
				`A previous account broker is still running (PID ${connection.pid}). Stop it before using this version of Credne.`,
			);
		}
		return true;
	}

	private remember(connection: BrokerConnection): void {
		this.connection = connection;
		this.checkedAt = Date.now();
	}
}

/**
 * Broker executable lookup: `PI_ACCOUNTS_BROKER`, then `dirs` in order (the app's own `bin/`, then the
 * agent bin directory), then PATH.
 */
export function locateBrokerBinary(dirs: readonly string[]): string | undefined {
	const configured = process.env.PI_ACCOUNTS_BROKER;
	if (configured) return existsSync(configured) ? configured : undefined;
	const name = process.platform === "win32" ? "credne-broker.exe" : "credne-broker";
	for (const dir of [...dirs, ...(process.env.PATH ?? "").split(delimiter)]) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}

// Broker responses are wire input: parse them field by field instead of trusting their shape.

function field(data: unknown, name: string): unknown {
	return typeof data === "object" && data !== null ? (data as Record<string, unknown>)[name] : undefined;
}

function optionalString(data: unknown, name: string): string | undefined {
	const value = field(data, name);
	return typeof value === "string" && value !== "" ? value : undefined;
}

function optionalNumber(data: unknown, name: string): number | undefined {
	const value = field(data, name);
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalStrings(data: unknown, name: string): string[] | undefined {
	const value = field(data, name);
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

/** Reads raw discovery IDs from either the broker wire or the persisted catalog. */
export function parseReasoningEfforts(value: unknown): string[] | undefined {
	return Array.isArray(value)
		? value.filter(
				(effort): effort is string =>
					typeof effort === "string" && effort !== "off" && MODEL_THINKING_LEVEL_PATTERN.test(effort),
			)
		: undefined;
}

function parseLoginAuthorization(data: unknown, state: string): BrokerLoginAuthorization {
	const url = optionalString(data, "url");
	if (!url || URL.parse(url)?.protocol !== "https:" || optionalString(data, "riskWarning")) {
		throw new BrokerError("Broker returned no valid login URL");
	}
	const flow = field(data, "flow");
	if (flow !== undefined && flow !== "browser" && flow !== "device") {
		throw new BrokerError("Broker returned an unknown login flow");
	}
	return {
		type: flow ?? "browser",
		state,
		url,
		userCode: optionalString(data, "userCode"),
		instructions: optionalString(data, "instructions"),
	};
}

function parseProviders(data: unknown): BrokerProvider[] {
	if (!Array.isArray(data)) throw new BrokerError("Broker returned an invalid provider list");
	return data.flatMap((entry): BrokerProvider[] => {
		const id = optionalString(entry, "id");
		const name = optionalString(entry, "name");
		const authMethods = (optionalStrings(entry, "authMethods") ?? []).filter(
			(method): method is BrokerAuthMethod => method === "api-key" || method === "oauth",
		);
		return id && name && authMethods.length > 0 ? [{ id, name, authMethods: [...new Set(authMethods)] }] : [];
	});
}

function parseAccounts(data: unknown): BrokerAccount[] {
	if (!Array.isArray(data)) throw new BrokerError("Broker returned an invalid account list");
	return data.flatMap((entry): BrokerAccount[] => {
		const id = optionalString(entry, "id");
		const key = optionalString(entry, "key");
		const provider = optionalString(entry, "provider");
		const kind = field(entry, "kind");
		if (!id || !key || !provider || (kind !== "oauth" && kind !== "api-key" && kind !== "api-credits")) return [];
		const lastError = field(entry, "lastError");
		const lastErrorMessage = optionalString(lastError, "message");
		return [
			{
				id,
				key,
				provider,
				kind,
				source: optionalString(entry, "source") ?? "file",
				label: optionalString(entry, "label"),
				email: optionalString(entry, "email"),
				plan: optionalString(entry, "plan"),
				status: optionalString(entry, "status") ?? "unknown",
				statusMessage: optionalString(entry, "statusMessage"),
				disabled: field(entry, "disabled") === true,
				unavailable: field(entry, "unavailable") === true,
				quotaExceeded: field(entry, "quotaExceeded") === true,
				quotaReason: optionalString(entry, "quotaReason"),
				retryAfter: optionalString(entry, "retryAfter"),
				lastError: lastErrorMessage
					? {
							code: optionalString(lastError, "code"),
							message: lastErrorMessage,
							httpStatus: optionalNumber(lastError, "httpStatus"),
						}
					: undefined,
				modelCount: optionalNumber(entry, "modelCount") ?? 0,
			},
		];
	});
}

function parseUsage(data: unknown): BrokerUsage {
	const status = field(data, "status");
	if (status === "unavailable" || status === "unsupported") {
		return {
			status,
			reason: optionalString(data, "reason") ?? "Provider usage is not available.",
			windows: [],
			credits: [],
		};
	}
	const rawWindows = field(data, "windows");
	const rawCredits = field(data, "credits");
	if (status !== "available" || !Array.isArray(rawWindows) || !Array.isArray(rawCredits)) {
		throw new BrokerError("Broker returned invalid usage data");
	}
	const windows = rawWindows.map((entry): BrokerQuotaWindow => {
		const label = optionalString(entry, "label");
		const usedPercent = optionalNumber(entry, "usedPercent");
		const resetAt = optionalString(entry, "resetAt");
		if (
			!label ||
			usedPercent === undefined ||
			usedPercent < 0 ||
			usedPercent > 100 ||
			(resetAt && !Number.isFinite(Date.parse(resetAt)))
		) {
			throw new BrokerError("Broker returned an invalid quota window");
		}
		const durationMs = optionalNumber(entry, "durationMs");
		const fetchedAt = optionalNumber(entry, "fetchedAt");
		return { label, usedPercent, resetAt, durationMs, fetchedAt };
	});
	const credits = rawCredits.map((entry): BrokerCredit => {
		const label = optionalString(entry, "label");
		const unit = optionalString(entry, "unit");
		const amount = optionalNumber(entry, "amount");
		const unlimited = field(entry, "unlimited") === true;
		if (!label || !unit || (amount === undefined && !unlimited) || (amount !== undefined && amount < 0)) {
			throw new BrokerError("Broker returned invalid credit data");
		}
		return { label, unit, amount, unlimited };
	});
	if (windows.length === 0 && credits.length === 0) {
		return {
			status: "unavailable",
			reason: "Provider did not report quota windows or credits.",
			windows: [],
			credits: [],
		};
	}
	return { status, windows, credits };
}

function parseResetPreview(data: unknown): BrokerResetPreview {
	const availableCount = optionalNumber(data, "availableCount");
	const rows = field(data, "grants");
	const cooldownUntil = optionalString(data, "cooldownUntil");
	const confirmation = optionalString(data, "confirmation");
	if (
		availableCount === undefined ||
		!Number.isSafeInteger(availableCount) ||
		availableCount < 0 ||
		!Array.isArray(rows) ||
		(cooldownUntil && !Number.isFinite(Date.parse(cooldownUntil)))
	) {
		throw new BrokerError("Broker returned an invalid reset balance.");
	}
	const grants = rows.map((entry) => {
		const count = optionalNumber(entry, "count");
		const expiresAt = optionalString(entry, "expiresAt");
		const next = field(entry, "next");
		if (
			count === undefined ||
			!Number.isSafeInteger(count) ||
			count < 1 ||
			typeof next !== "boolean" ||
			(expiresAt && !Number.isFinite(Date.parse(expiresAt)))
		) {
			throw new BrokerError("Broker returned an invalid saved reset.");
		}
		return { count, expiresAt, next };
	});
	if (confirmation && (!availableCount || grants.filter((grant) => grant.next).length !== 1)) {
		throw new BrokerError("Broker returned an invalid reset offer.");
	}
	return { availableCount, grants, cooldownUntil, confirmation };
}

function parseModelKind(value: unknown): BrokerModel["kind"] {
	return value === "chat" || value === "classifier" ? value : undefined;
}

function parseModelCost(data: unknown): ModelCostRates | undefined {
	const input = optionalNumber(data, "input");
	const output = optionalNumber(data, "output");
	const cacheRead = optionalNumber(data, "cacheRead");
	const cacheWrite = optionalNumber(data, "cacheWrite");
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return;
	if (input < 0 || output < 0 || cacheRead < 0 || cacheWrite < 0) return;
	return { input, output, cacheRead, cacheWrite };
}

function parseModels(data: unknown): BrokerModel[] {
	if (!Array.isArray(data)) throw new BrokerError("Broker returned an invalid model list");
	return data.flatMap((entry): BrokerModel[] => {
		const id = optionalString(entry, "id");
		if (!id) return [];
		return [
			{
				id,
				kind: parseModelKind(field(entry, "kind")),
				displayName: optionalString(entry, "displayName"),
				provider: optionalString(entry, "provider"),
				api: optionalString(entry, "api"),
				contextLength: optionalNumber(entry, "contextLength"),
				maxCompletionTokens: optionalNumber(entry, "maxCompletionTokens"),
				thinking: field(entry, "thinking") === true,
				thinkingLevels: optionalStrings(entry, "thinkingLevels"),
				reasoningEfforts: parseReasoningEfforts(field(entry, "reasoningEfforts")),
				inputModalities: optionalStrings(entry, "inputModalities"),
				cost: parseModelCost(field(entry, "cost")),
			},
		];
	});
}
