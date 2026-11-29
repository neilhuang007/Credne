// Compacts a subagent worker: its own model writes one continuation summary of the messages the compaction replaces,
// following the focus of the worker's agent profile, and the worker keeps its most recent messages. Also tells when a
// worker is low enough on context to compact.
import type { CompactionResult } from "../../core/compaction/compaction.ts";
import { writeWorkerSummary } from "../../core/compaction/worker-summary.ts";
import type { ContextUsage, ExtensionContext, SessionBeforeCompactEvent } from "../../core/extensions/types.ts";
import { WORKER_COMPACT_FOCUS_ENV } from "../subagent/worker-prompt.ts";
import { chatCaller, createUsageMeter, requestChars } from "./pipeline.ts";

// The share of its context window a worker keeps free: at or below it, the worker compacts before its next response.
const freeShare = 0.15;

/** Whether this process is a subagent worker, which the runner marks with its worker ID. */
export function isWorkerProcess(): boolean {
	return Boolean(process.env.PI_SUBAGENT_WORKER_ID);
}

/** Whether free context is at or below 15% of the window; false while the context size is not known. */
export function isLowOnContext(usage: ContextUsage | undefined): boolean {
	if (!usage || usage.tokens === null) return false;
	return usage.contextWindow - usage.tokens <= usage.contextWindow * freeShare;
}

/**
 * Compacts the worker with one summary written by its own model and returns the compaction to store, which keeps the
 * entries from the preparation's kept boundary on. Rejects when the summary request fails twice, and with the abort
 * reason once `event.signal` aborts.
 */
export async function compactWorker(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
): Promise<CompactionResult> {
	const model = ctx.model;
	// The core compacts only with a session model; the context type allows none.
	if (!model) throw new Error("there is no session model to compact for");
	const { preparation, signal } = event;
	const meter = createUsageMeter();
	const summary = await writeWorkerSummary(
		preparation.previousSummary,
		// A worker's run is one user-message span, so most of what is replaced is that span's prefix.
		[...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
		process.env[WORKER_COMPACT_FOCUS_ENV]?.trim() || undefined,
		requestChars(model),
		// Nothing reads this request's prefix again, so it pays for no cache write.
		chatCaller(model, "none", meter, ctx),
		signal,
	);
	return {
		summary,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		usage: meter.total(),
	};
}
