import { isAbsolute, join, relative } from "node:path";
import { type AutocompleteItem, visibleWidth } from "@earendil-works/pi-tui";
import { getAgentDir, getPackageDir, getRuntimePackageDir } from "../../config.ts";
import { classifierMode, GEMINI_DECISION_ID } from "../../core/classifier-selection.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { isToolCallEventType } from "../../core/extensions/types.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { findAliasRowOfModel, resolveAliasRow } from "../subagent/model-aliases.ts";
import { accountDisplayName, accountProviderId, TYPESAFE_PROVIDER } from "./catalog.ts";
import { type BrokerAccount, BrokerClient, type BrokerQuotaWindow, locateBrokerBinary } from "./client.ts";
import {
	ACCOUNT_SUBCOMMANDS,
	type AccountCommandDeps,
	resetAccountUsage,
	runAccountCommand,
	signInAgain,
} from "./commands.ts";
import { ADD_ARGUMENTS } from "./enrollment.ts";
import { AccountRegistry } from "./registry.ts";

// Refresh on session activity, not a timer that would keep an otherwise idle broker alive.
const USAGE_REFRESH_MS = 60_000;
const USAGE_TIMEOUT_MS = 8_000;

const NO_JEV_ACCOUNT_WARNING =
	"No Jev account. Add one with /accounts add jev; decisions fall back to gpt-6-luna or the session model.";

export function createAccountBrokerClient(agentDir = getAgentDir()): BrokerClient {
	return new BrokerClient({
		home: join(agentDir, "accounts"),
		locateBinary: () =>
			locateBrokerBinary([join(getRuntimePackageDir(), "bin"), join(getPackageDir(), "bin"), join(agentDir, "bin")]),
	});
}

/** CLI selection happens before session_start. A known explicit pin already has a usable model. */
export interface AccountModelLookup {
	pin?: { provider: string; model: string };
	warn: (message: string) => void;
}

/** Registers accounts and pools backed by the shared oh-my-pi daemon. */
export default function accountsExtension(
	pi: ExtensionAPI,
	agentDir = getAgentDir(),
	lookup?: AccountModelLookup,
): void | Promise<void> {
	const client = createAccountBrokerClient(agentDir);
	const home = client.home;

	// The broker reports the account that served the last pool request in a response header.
	let statusContext: ExtensionContext | undefined;
	let sessionGeneration = 0;
	let startupAccounts: BrokerAccount[] | undefined;
	let servingAccountKey: string | undefined;
	let quotaKey: string | undefined;
	let quotaRequest: AbortController | undefined;
	let lastQuotaReadAt = 0;

	const showQuota = (ctx: ExtensionContext, key: string | undefined): void => {
		const setBadge = ctx.ui.setMainEditorBadge;
		if (!setBadge || process.env.PI_OFFLINE) return;
		if (key !== quotaKey) {
			quotaRequest?.abort();
			quotaRequest = undefined;
			quotaKey = key;
			lastQuotaReadAt = 0;
			setBadge(undefined);
		}
		if (!key || quotaRequest || Date.now() - lastQuotaReadAt < USAGE_REFRESH_MS) return;

		const request = new AbortController();
		quotaRequest = request;
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(USAGE_TIMEOUT_MS)]);
		void client
			.accountUsageIfRunning(key, signal)
			.then(
				(usage) => {
					if (request.signal.aborted) return;
					// If the daemon is stopped, try again as soon as the next inference starts it.
					if (usage) lastQuotaReadAt = Date.now();
					setBadge(usage?.status === "available" && usage.windows.length ? quotaBadge(usage.windows) : undefined);
				},
				() => {
					if (request.signal.aborted) return;
					lastQuotaReadAt = Date.now();
					setBadge(undefined);
				},
			)
			.finally(() => {
				if (quotaRequest === request) quotaRequest = undefined;
			});
	};

	const showCurrentAccount = (ctx: ExtensionContext): void => {
		const spec = registry.provider(ctx.model?.provider ?? "");
		statusContext = ctx;
		const key = spec?.target.type === "account" ? spec.target.key : spec && servingAccountKey;
		const served = spec?.target.type === "pool" && key ? registry.accountByKey(key) : undefined;
		ctx.ui.setStatus(
			"accounts",
			spec ? (served ? `account: ${spec.name} -> ${served.name}` : `account: ${spec.name}`) : undefined,
		);
		showQuota(ctx, key && registry.isSubscriptionAccount(key) ? key : undefined);
	};

	// Cached broker accounts register synchronously so a resumed session can restore its account.
	const registry = new AccountRegistry(
		pi,
		client,
		join(home, "catalog.json"),
		(providerId, key, modelId, sessionId) => {
			if (!statusContext) return;
			try {
				const { model, sessionManager } = statusContext;
				if (model?.provider !== providerId || model.id !== modelId || sessionId !== sessionManager.getSessionId())
					return;
				servingAccountKey = key;
				showCurrentAccount(statusContext);
			} catch {
				// The context went stale after a session switch; the next event refreshes the status.
			}
		},
	);
	const deps: AccountCommandDeps = { pi, client, registry };
	const prompted = new Set<string>();
	let prompting = false;
	let failedTurn = false;
	let lastLoginCheck = 0;

	// A cached model can disappear between restoring the session and reading the provider's live list.
	const recoverRetiredModel = async (ctx: ExtensionContext): Promise<void> => {
		const current = ctx.model;
		if (!current || !ctx.hasUI || process.env.PI_OFFLINE) return;
		const spec = registry.provider(current.provider);
		if (!spec || spec.disabled || spec.models.some((model) => model.id === current.id)) return;
		const row = findAliasRowOfModel(current.id);
		if (!row || !ctx.isIdle()) return;
		const choices = ctx.scopedModels.length
			? spec.models.filter((candidate) =>
					ctx.scopedModels.some(({ model }) => model.provider === current.provider && model.id === candidate.id),
				)
			: spec.models;
		const replacement = resolveAliasRow(row, choices);
		if (replacement && (await pi.setModel(replacement, { persist: false }))) {
			ctx.ui.notify(`${current.id} is unavailable. Using ${replacement.id} on ${spec.name}.`, "info");
		}
	};

	const offerLogin = async (ctx: ExtensionContext, accounts: BrokerAccount[]): Promise<void> => {
		if (!ctx.hasUI || prompting || process.env.PI_OFFLINE) return;
		lastLoginCheck = Date.now();
		const expired = accounts.filter(
			(account) => account.kind === "oauth" && !account.disabled && account.lastError?.code === "login_required",
		);
		for (const account of accounts) if (!expired.includes(account)) prompted.delete(account.key);
		const pending = expired.filter((entry) => !prompted.has(entry.key));
		const account = pending.find((entry) => accountProviderId(entry.id) === ctx.model?.provider) ?? pending[0];
		if (!account) return;
		prompted.add(account.key);
		prompting = true;
		const generation = sessionGeneration;
		try {
			await withErrors(ctx, async () => {
				const accepted = await ctx.ui.confirm(
					"Sign in again?",
					`${accountDisplayName(account)} needs a new login. You can also use /accounts login later.`,
				);
				if (accepted && generation === sessionGeneration) await signInAgain(deps, ctx, account);
			});
		} finally {
			prompting = false;
		}
	};

	let hasWarnedAboutClassifier = false;
	const warnIfNoClassifier = (ctx: ExtensionContext): void => {
		if (hasWarnedAboutClassifier || !ctx.hasUI) return;
		const mode = classifierMode(ctx.modelRegistry.classifierMode);
		if (
			mode !== "jev" &&
			registry.provider("pool:google")?.classifiers?.some((model) => model.id === GEMINI_DECISION_ID)
		)
			return;
		if (mode === "gemini") {
			ctx.ui.notify(
				"Gemini Decisions unavailable. Add a Google key with /accounts add google or update the broker.",
				"warning",
			);
		} else {
			if (registry.hasEnabledAccount(TYPESAFE_PROVIDER)) return;
			ctx.ui.notify(
				mode === "jev" ? "Jev unavailable. Add a TypeSafe key with /accounts add jev." : NO_JEV_ACCOUNT_WARNING,
				"warning",
			);
		}
		hasWarnedAboutClassifier = true;
	};

	pi.on("session_start", (_event, ctx) => {
		const generation = ++sessionGeneration;
		servingAccountKey = undefined;
		showCurrentAccount(ctx);
		// Refresh only from an already running broker: opening a session must not start it.
		void (async () => {
			const fresh = startupAccounts;
			startupAccounts = undefined;
			if (!fresh && !(await client.connectExisting())) return;
			if (generation !== sessionGeneration || !statusContext) return;
			const accounts = fresh ?? (await registry.sync(statusContext));
			// The user may have selected another model or left the session while the catalog was loading.
			if (generation !== sessionGeneration || !statusContext) return;
			showCurrentAccount(statusContext);
			warnIfNoClassifier(statusContext);
			await recoverRetiredModel(statusContext);
			if (generation !== sessionGeneration || !statusContext) return;
			await offerLogin(statusContext, accounts);
		})().catch(() => {});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		sessionGeneration++;
		statusContext = undefined;
		showQuota(ctx, undefined);
	});
	pi.on("model_select", ({ model, previousModel }, ctx) => {
		if (model.provider !== previousModel?.provider || model.id !== previousModel.id) servingAccountKey = undefined;
		showCurrentAccount(ctx);
	});
	pi.on("agent_end", ({ messages }) => {
		const last = messages.at(-1);
		failedTurn = last?.role === "assistant" && last.stopReason === "error";
	});
	pi.on("agent_settled", ({ aborted }, ctx) => {
		showCurrentAccount(ctx);
		if (aborted || !ctx.hasUI || process.env.PI_OFFLINE || !registry.provider(ctx.model?.provider ?? "")) return;
		if (!failedTurn && Date.now() - lastLoginCheck < USAGE_REFRESH_MS) return;
		// Pool failover can hide a rejected subscription even when the final answer succeeded.
		const generation = sessionGeneration;
		const refreshModel = failedTurn;
		const status = refreshModel
			? registry.sync(ctx, AbortSignal.timeout(15_000))
			: client.listAccounts(AbortSignal.timeout(USAGE_TIMEOUT_MS));
		void status
			.then(async (accounts) => {
				if (refreshModel && generation === sessionGeneration) await recoverRetiredModel(ctx);
				if (generation === sessionGeneration && ctx.isIdle()) await offerLogin(ctx, accounts);
			})
			.catch(() => {});
	});

	// The accounts home holds credentials, including unused legacy files. Keep it out of model context.
	// Shell tools run as the same OS user and are not covered; see broker/README.md.
	pi.on("tool_call", (event, ctx) => {
		if (
			!isToolCallEventType("read", event) &&
			!isToolCallEventType("edit", event) &&
			!isToolCallEventType("write", event)
		) {
			return undefined;
		}
		if (!isInside(resolveToCwd(event.input.path, ctx.cwd), home)) return undefined;
		return {
			block: true,
			reason: "Account credentials are managed by the account broker and are not accessible to tools.",
		};
	});

	pi.registerCommand("accounts", {
		description: "Manage accounts, sign in again, or choose the account for this session",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const [subcommand, ...rest] = prefix.split(/\s+/);
			if (rest.length === 0) {
				const items = ACCOUNT_SUBCOMMANDS.filter((name) => name.startsWith(subcommand ?? "")).map((name) => ({
					value: name,
					label: name,
				}));
				return items.length > 0 ? items : null;
			}
			if (!ACCOUNT_SUBCOMMANDS.some((name) => name === subcommand)) return null;
			const query = rest.join(" ").toLowerCase();
			const items =
				subcommand === "add"
					? ADD_ARGUMENTS.filter((entry) => entry.id.startsWith(query)).map((entry) => ({
							value: `add ${entry.id}`,
							label: entry.id,
							description: entry.label,
						}))
					: registry
							.providers()
							.filter(
								(spec) =>
									subcommand !== "login" ||
									(spec.target.type === "account" && registry.isSubscriptionAccount(spec.target.key)),
							)
							.filter((spec) => spec.id.toLowerCase().includes(query) || spec.name.toLowerCase().includes(query))
							.map((spec) => ({ value: `${subcommand} ${spec.id}`, label: spec.id, description: spec.name }));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) =>
			withErrors(ctx, async () => {
				await runAccountCommand(deps, args, ctx);
				if (statusContext) showCurrentAccount(statusContext);
			}),
	});

	pi.registerCommand("reset", {
		description: "Review saved resets and confirm using one on a Claude or ChatGPT subscription",
		getArgumentCompletions: (prefix) => {
			const query = prefix.trim().toLowerCase();
			const items = registry
				.providers()
				.filter(
					(spec) =>
						spec.target.type === "account" &&
						registry.isResetAccount(spec.target.key) &&
						(spec.id.toLowerCase().includes(query) || spec.name.toLowerCase().includes(query)),
				)
				.map((spec) => ({ value: spec.id, label: spec.id, description: spec.name }));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) =>
			withErrors(ctx, async () => {
				const resetKey = await resetAccountUsage(deps, args, ctx);
				if (resetKey && resetKey === quotaKey) showQuota(ctx, undefined);
				if (statusContext) showCurrentAccount(statusContext);
			}),
	});

	// Explicit CLI lookups resolve before session_start. Wait here while the loader can still register new IDs.
	if (!lookup) return;
	const { pin, warn } = lookup;
	if (pin && registry.provider(pin.provider)?.models.some((model) => model.id === pin.model)) return;
	return registry.refreshFromBroker().then((accounts) => {
		startupAccounts = accounts;
		if (!accounts && registry.providers().length) {
			warn("Using cached account models. Open /accounts to refresh the catalog.");
		}
		for (const account of accounts ?? []) {
			if (!account.disabled && account.lastError?.code === "login_required") {
				warn(`${accountDisplayName(account)} needs /accounts login. Its model list may be stale.`);
			}
		}
	});
}

function quotaBadge(windows: readonly BrokerQuotaWindow[]): (width: number) => string {
	const limits = windows.map(({ label, usedPercent }) => ({
		// Quota labels are broker wire data: keep control characters out of the terminal border.
		label: stripAnsi(label)
			.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
			.trim()
			.replace(/^(?:(?:Claude|Codex|ChatGPT) )?5(?:[ -]*hours?|h)\b/i, "5h")
			.replace(/^(?:(?:Claude|Codex|ChatGPT) )?(?:7(?:[ -]*days?|d)|weekly)\b/i, "weekly"),
		percent: Math.round(usedPercent),
	}));
	// Prefer more complete windows over a longer bar; never clip a label or a percentage.
	const variants: { text: string; width: number }[] = [];
	for (let count = limits.length; count > 0; count--) {
		for (const slots of [7, 5, 3]) {
			const labels = limits.slice(0, count).map(({ label, percent }) => {
				const filled = Math.round((percent * slots) / 100);
				const bar = `[${"#".repeat(filled)}${"-".repeat(slots - filled)}]`;
				return `${label ? `${label} : ` : ""}${bar} ${percent}%`;
			});
			const text = ` ${labels.join(" | ")} `;
			variants.push({ text, width: visibleWidth(text) });
		}
	}
	return (width) => variants.find((badge) => badge.width <= width)?.text ?? "";
}

async function withErrors(ctx: ExtensionContext, run: () => Promise<void>): Promise<void> {
	try {
		await run();
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

function isInside(path: string, directory: string): boolean {
	const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
	const rel = relative(normalize(directory), normalize(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
