// Queues child process jobs and keeps ownership until their runners actually settle.
import { randomUUID } from "node:crypto";

export type BackgroundJobState<TResult> =
	| { status: "queued" }
	| { status: "running" }
	| { status: "completed"; result: TResult }
	| { status: "failed"; error: string }
	| { status: "cancelled"; result?: TResult };

export interface BackgroundJob<TInput, TResult> {
	id: string;
	input: TInput;
	state: BackgroundJobState<TResult>;
}

export type CancelStatus = "cancelled" | "not_found" | "already_done";

interface ActiveJob<TInput, TResult> {
	job: BackgroundJob<TInput, TResult>;
	controller: AbortController;
	settlement: Promise<void>;
}

/** Runs a FIFO session queue with at most four active child process runners. */
export class BackgroundJobManager<TInput, TResult> {
	private readonly queued = new Map<string, BackgroundJob<TInput, TResult>>();
	private queueHead?: IterableIterator<BackgroundJob<TInput, TResult>>;
	private readonly active = new Map<string, ActiveJob<TInput, TResult>>();
	private readonly history?: Map<string, BackgroundJob<TInput, TResult>>;
	private readonly run: (input: TInput, signal: AbortSignal) => Promise<TResult>;
	private readonly onComplete: (job: BackgroundJob<TInput, TResult>) => void | Promise<void>;
	private isShutdown = false;

	/** Discard history when the completion callback hands results to a separate owner. */
	constructor(
		run: (input: TInput, signal: AbortSignal) => Promise<TResult>,
		onComplete: (job: BackgroundJob<TInput, TResult>) => void | Promise<void>,
		history: "retain" | "discard" = "retain",
	) {
		this.run = run;
		this.onComplete = onComplete;
		if (history === "retain") this.history = new Map();
	}

	/** Enqueues work and returns its session unique identifier. */
	enqueue(input: TInput): string {
		if (this.isShutdown) throw new Error("Background job manager is shut down");
		const id = randomUUID();
		const job: BackgroundJob<TInput, TResult> = { id, input, state: { status: "queued" } };
		this.queued.set(id, job);
		this.history?.set(id, job);
		this.drain();
		return id;
	}

	/** Returns snapshots in submission order, excluding settled jobs when history is discarded. */
	list(): BackgroundJob<TInput, TResult>[] {
		if (this.history) return Array.from(this.history.values(), (job) => this.snapshot(job));
		const jobs = Array.from(this.active.values(), ({ job }) => this.snapshot(job));
		for (const job of this.queued.values()) jobs.push(this.snapshot(job));
		return jobs;
	}

	/** Cancels queued work or waits until a running child process relinquishes its slot. */
	async cancel(id: string): Promise<CancelStatus> {
		const queued = this.queued.get(id);
		if (queued) {
			this.queued.delete(id);
			if (!this.queued.size) this.queueHead = undefined;
			queued.state = { status: "cancelled" };
			this.notify(queued);
			return "cancelled";
		}
		const active = this.active.get(id);
		if (!active) return this.history?.has(id) ? "already_done" : "not_found";
		active.controller.abort();
		await active.settlement;
		return "cancelled";
	}

	/** Drops queued work and waits for aborted runners while suppressing result delivery. */
	async shutdown(): Promise<void> {
		this.isShutdown = true;
		if (this.history) {
			for (const job of this.queued.values()) job.state = { status: "cancelled" };
		}
		this.queued.clear();
		this.queueHead = undefined;
		const settlements = [];
		for (const { controller, settlement } of this.active.values()) {
			controller.abort();
			settlements.push(settlement);
		}
		await Promise.all(settlements);
	}

	private drain(): void {
		if (this.isShutdown) return;
		while (this.active.size < 4 && this.queued.size) {
			// Keep the cursor across admissions so a large backlog does not repeatedly scan deleted entries.
			this.queueHead ??= this.queued.values();
			const next = this.queueHead.next();
			if (next.done) break;
			const job = next.value;
			this.queued.delete(job.id);
			if (!this.queued.size) this.queueHead = undefined;
			job.state = { status: "running" };
			const controller = new AbortController();
			const settlement = Promise.resolve().then(() => this.execute(job, controller.signal));
			this.active.set(job.id, { job, controller, settlement });
		}
	}

	private async execute(job: BackgroundJob<TInput, TResult>, signal: AbortSignal): Promise<void> {
		let state: BackgroundJobState<TResult> = { status: "cancelled" };
		if (!signal.aborted) {
			try {
				const result = await this.run(job.input, signal);
				state = signal.aborted ? { status: "cancelled", result } : { status: "completed", result };
			} catch (error) {
				if (!signal.aborted)
					state = { status: "failed", error: error instanceof Error ? error.message : String(error) };
			}
		}
		job.state = state;
		this.active.delete(job.id);
		this.drain();
		this.notify(job);
	}

	private notify(job: BackgroundJob<TInput, TResult>): void {
		if (this.isShutdown) return;
		try {
			void Promise.resolve(this.onComplete(this.snapshot(job))).catch(() => {});
		} catch {
			// Delivery belongs to the consumer and cannot prevent the queue from advancing.
		}
	}

	private snapshot(job: BackgroundJob<TInput, TResult>): BackgroundJob<TInput, TResult> {
		return { ...job, state: { ...job.state } };
	}
}
