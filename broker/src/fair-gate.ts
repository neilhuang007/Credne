// Queues broker admissions by session and spaces paced admissions without accumulating credit.

type AdmissionFailure = "busy" | "timeout" | "full" | "closed" | "unavailable";

const admissionMessages: Record<AdmissionFailure, string> = {
	busy: "Admission is not available immediately",
	timeout: "Admission wait timed out",
	full: "Admission queue is full",
	closed: "Admission gate is closed",
	unavailable: "Account is unavailable",
};

/** A local admission failure, not a provider failure. */
export class AdmissionError extends Error {
	readonly reason: AdmissionFailure;

	constructor(reason: AdmissionFailure, message = admissionMessages[reason]) {
		super(message);
		this.name = "AdmissionError";
		this.reason = reason;
	}
}

type Waiter = {
	session: string;
	deadline: number;
	signal: AbortSignal;
	onAbort: () => void;
	beforeStart?: () => void;
	resolve: (release: () => void) => void;
	reject: (error: unknown) => void;
};

const MAX_WAITING = 64;
const MAX_WAITING_PER_SESSION = 8;
const MAX_TIMER_DELAY = 2_147_483_647;
const noRelease = () => {};

/** A round-robin admission gate for in-flight work, request pacing, or both. */
export class FairGate {
	private readonly concurrency: number;
	private readonly interval: number;
	private readonly maxWaitMs: number;
	private readonly sessions = new Map<string, Waiter[]>();
	// Every waiter has the same timeout, so insertion order is also deadline order.
	private readonly waiting = new Set<Waiter>();
	private lastSession: string | undefined;
	private inFlight = 0;
	private nextStart = 0;
	private closed = false;
	private wake: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;

	constructor(options: { concurrency?: number; requestsPerMinute?: number; maxWaitMs?: number }) {
		this.concurrency = options.concurrency ?? Infinity;
		this.interval = options.requestsPerMinute === undefined ? 0 : 60_000 / options.requestsPerMinute;
		this.maxWaitMs = options.maxWaitMs ?? 30_000;
		if (this.concurrency !== Infinity && (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1)) {
			throw new RangeError("concurrency must be a positive safe integer or Infinity");
		}
		if (options.requestsPerMinute !== undefined && !(this.interval > 0 && this.interval < Infinity)) {
			throw new RangeError("requestsPerMinute must give a positive finite interval");
		}
		if (!(this.maxWaitMs >= 0) || (this.interval > 0 && this.maxWaitMs === Infinity)) {
			throw new RangeError("maxWaitMs must be nonnegative and finite when pacing");
		}
	}

	/** True when no requests are in flight or waiting. */
	get idle(): boolean {
		return this.inFlight === 0 && this.waiting.size === 0;
	}

	/** Calls beforeStart synchronously just before granting admission and returns an idempotent release. */
	acquire(session: string, signal: AbortSignal, immediateOnly = false, beforeStart?: () => void): Promise<() => void> {
		if (signal.aborted) return Promise.reject(signal.reason);
		if (this.closed) return Promise.reject(new AdmissionError("closed"));
		// A delayed wake must not make expired waiters count against a new admission.
		if (this.waiting.size > 0 && (immediateOnly || this.queueIsFull(session))) this.drain();
		const now = performance.now();
		if (this.waiting.size === 0 && this.canStart(now)) {
			try {
				return Promise.resolve(this.grant(session, signal, beforeStart));
			} catch (error) {
				return Promise.reject(error);
			}
		}
		if (immediateOnly) return Promise.reject(new AdmissionError("busy"));
		if (this.maxWaitMs === 0) return Promise.reject(new AdmissionError("timeout"));
		if (this.queueIsFull(session)) return Promise.reject(new AdmissionError("full"));

		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				session,
				deadline: now + this.maxWaitMs,
				signal,
				onAbort: () => {
					this.remove(waiter);
					reject(signal.reason);
					this.drain();
				},
				beforeStart,
				resolve,
				reject,
			};
			this.waiting.add(waiter);
			const queue = this.sessions.get(session);
			if (queue) queue.push(waiter);
			else this.sessions.set(session, [waiter]);
			signal.addEventListener("abort", waiter.onAbort, { once: true });
			this.drain();
		});
	}

	/** Defers new admissions until at least delayMs from now, without shortening an existing pause. */
	cooldown(delayMs: number): void {
		if (this.closed || !(delayMs > 0)) return;
		this.nextStart = Math.max(this.nextStart, performance.now() + delayMs);
		this.drain();
	}

	/** Rejects queued and future admissions without revoking permits already granted. */
	close(): void {
		this.closed = true;
		this.clearWake();
		for (const waiter of this.waiting) {
			this.remove(waiter);
			waiter.reject(new AdmissionError("closed"));
		}
		this.lastSession = undefined;
	}

	private queueIsFull(session: string): boolean {
		return this.waiting.size >= MAX_WAITING || (this.sessions.get(session)?.length ?? 0) >= MAX_WAITING_PER_SESSION;
	}

	private canStart(now: number): boolean {
		return this.inFlight < this.concurrency && now >= this.nextStart;
	}

	private grant(session: string, signal: AbortSignal, beforeStart?: () => void): () => void {
		// Another abort listener can drain the gate before this waiter's abort listener runs.
		signal.throwIfAborted();
		beforeStart?.();
		this.lastSession = session;
		// Start from the actual admission time, not the last scheduled wake, so a late wake cannot cause a burst.
		if (this.interval > 0) this.nextStart = performance.now() + this.interval;
		if (this.concurrency === Infinity) return noRelease;
		this.inFlight++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.inFlight--;
			this.drain();
		};
	}

	private drain(): void {
		while (this.waiting.size > 0) {
			const now = performance.now();
			const oldest = this.waiting.values().next().value!;
			if (oldest.deadline <= now) {
				this.remove(oldest);
				oldest.reject(oldest.signal.aborted ? oldest.signal.reason : new AdmissionError("timeout"));
				continue;
			}
			if (!this.canStart(now)) {
				const eligibleAt = this.inFlight < this.concurrency ? this.nextStart : Infinity;
				this.scheduleWake(Math.min(oldest.deadline, eligibleAt), now);
				return;
			}
			const sessions = this.sessions.keys();
			const first = sessions.next().value!;
			// A new session can take the next turn even if the previous session was the only one backlogged.
			const alternate = first === this.lastSession ? sessions.next().value : undefined;
			if (alternate !== undefined) this.rotate(first);
			const session = alternate ?? first;
			const waiter = this.sessions.get(session)![0];
			this.remove(waiter);
			try {
				const release = this.grant(session, waiter.signal, waiter.beforeStart);
				this.rotate(session);
				waiter.resolve(release);
			} catch (error) {
				waiter.reject(error);
			}
		}
		this.clearWake();
	}

	private remove(waiter: Waiter): void {
		this.waiting.delete(waiter);
		const queue = this.sessions.get(waiter.session)!;
		queue.splice(queue.indexOf(waiter), 1);
		if (queue.length === 0) this.sessions.delete(waiter.session);
		waiter.signal.removeEventListener("abort", waiter.onAbort);
	}

	private rotate(session: string): void {
		const queue = this.sessions.get(session);
		if (!queue) return;
		this.sessions.delete(session);
		this.sessions.set(session, queue);
	}

	private scheduleWake(at: number, now: number): void {
		if (this.wake?.at === at) return;
		this.clearWake();
		if (at === Infinity) return;
		const timer = setTimeout(
			() => {
				this.wake = undefined;
				this.drain();
			},
			Math.min(MAX_TIMER_DELAY, Math.ceil(at - now)),
		);
		this.wake = { at, timer };
	}

	private clearWake(): void {
		if (this.wake === undefined) return;
		clearTimeout(this.wake.timer);
		this.wake = undefined;
	}
}
