import { RATE_LIMIT_RETRY_MIN_MS } from "../../packages/ai/src/utils/retry.ts";
import type { Account, Accounts } from "./accounts.ts";
import { AdmissionError, FairGate } from "./fair-gate.ts";
import { relay } from "./relay.ts";
import type { Attempt } from "./transport.ts";

const noRelease = () => {};

function statsFor(account: Account): NonNullable<Account["admission"]> {
	account.admission ??= { sends: 0, rateLimitEvents: 0, waitMs: 0 };
	return account.admission;
}

export class AccountUnavailable extends AdmissionError {
	constructor(
		readonly account: Account,
		readonly status: 403 | 409 | "cooling",
		message: string,
	) {
		super("unavailable", message);
	}
}

export class AccountAdmission {
	private readonly slots = new Map<string, FairGate>();
	private readonly budgets = new Map<string, FairGate>();

	constructor(
		private readonly accounts: Accounts,
		private readonly defaultConcurrency: number,
	) {}

	async acquire(account: Account, session: string, signal: AbortSignal, immediateOnly = false): Promise<() => void> {
		signal.throwIfAborted();
		const id = account.record.id;
		const limits = this.accounts.limits.get(id);
		const concurrency = limits?.maxConcurrency ?? this.defaultConcurrency;
		if (!concurrency) return noRelease;
		let slots = this.slots.get(id);
		if (!slots) {
			slots = new FairGate({ concurrency, maxWaitMs: limits ? undefined : Infinity });
			this.slots.set(id, slots);
		}
		const stats = limits && statsFor(account);
		const entered = stats ? performance.now() : 0;
		let release: () => void;
		try {
			release = await slots.acquire(session, signal, immediateOnly);
		} finally {
			if (stats) stats.waitMs += performance.now() - entered;
		}
		const gate = slots;
		const leave = limits
			? release
			: () => {
					release();
					if (gate.idle && this.slots.get(id) === gate) this.slots.delete(id);
				};
		try {
			signal.throwIfAborted();
			this.checkAccount(account);
			return leave;
		} catch (error) {
			leave();
			throw error;
		}
	}

	sends(account: Account, session: string, immediateOnly = false): Attempt["admission"] {
		const id = account.record.id;
		const limits = this.accounts.limits.get(id);
		if (!limits) return undefined;
		const key = limits.sharedBudget === undefined ? `account:${id}` : `shared:${limits.sharedBudget}`;
		let gate = this.budgets.get(key);
		if (!gate) {
			gate = new FairGate({ requestsPerMinute: limits.requestsPerMinute });
			this.budgets.set(key, gate);
		}
		const budget = gate;
		const stats = statsFor(account);
		return {
			send: async (signal, dispatch) => {
				this.checkAccount(account);
				let response: Promise<Response> | undefined;
				const entered = performance.now();
				try {
					await budget.acquire(session, signal, immediateOnly, () => {
						this.checkAccount(account);
						stats.sends++;
						response = dispatch();
					});
				} catch (error) {
					if (!response && signal.aborted)
						throw new AdmissionError("timeout", "Request expired while waiting for broker admission.");
					throw error;
				} finally {
					stats.waitMs += performance.now() - entered;
				}
				return response!;
			},
			limited: (delayMs) => {
				stats.rateLimitEvents++;
				budget.cooldown(Math.max(RATE_LIMIT_RETRY_MIN_MS, delayMs));
			},
		};
	}

	acquireJudgeRequest(account: Account, signal: AbortSignal): Promise<() => void> {
		return this.accounts.limits.has(account.record.id)
			? Promise.resolve(noRelease)
			: this.acquire(account, "", signal);
	}

	judgeSends(account: Account): Attempt["admission"] {
		const admission = this.sends(account, "");
		if (!admission || !(this.accounts.limits.get(account.record.id)?.maxConcurrency ?? this.defaultConcurrency))
			return admission;
		return {
			limited: admission.limited,
			send: async (signal, dispatch) => {
				const release = await this.acquire(account, "", signal);
				const finish = () => {
					signal.removeEventListener("abort", finish);
					release();
				};
				signal.addEventListener("abort", finish, { once: true });
				try {
					const response = await admission.send(signal, dispatch);
					if (!response.body) {
						finish();
						return response;
					}
					return new Response(relay(response.body.getReader(), { chunks: [], ended: false }, finish), response);
				} catch (error) {
					finish();
					throw error;
				}
			},
		};
	}

	private checkAccount(account: Account): void {
		if (this.accounts.accounts.get(account.record.id) !== account)
			throw new AccountUnavailable(account, 409, "Selected account was removed or replaced.");
		if (account.record.disabled) throw new AccountUnavailable(account, 403, "Selected account was disabled.");
		if (account.cooldown > Date.now())
			throw new AccountUnavailable(account, "cooling", "Selected account is cooling down.");
	}

	close(): void {
		for (const gate of this.slots.values()) gate.close();
		for (const gate of this.budgets.values()) gate.close();
		this.slots.clear();
		this.budgets.clear();
	}
}
