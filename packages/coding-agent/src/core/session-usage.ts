// Collects session-wide usage from persisted messages, side calls, and subagent reports.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { SessionEntry } from "./session-manager.ts";
import { addUsageTotals, createUsageTotals, type UsageReceipt, type UsageTotals } from "./usage-totals.ts";

export const SUBAGENT_USAGE_ENTRY = "subagent-usage";
export const WEB_SEARCH_USAGE_ENTRY = "web-search-usage";

export interface SubagentUsageSnapshot {
	workerId: string;
	usage: UsageTotals;
}

const tokenTotals = {
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
};
const usageTotalsSchema = Type.Object({ ...tokenTotals, cost: Type.Number() });

export const subagentUsageSnapshotSchema = Type.Object({
	workerId: Type.String({ minLength: 1 }),
	usage: usageTotalsSchema,
});

export interface UsageCostBreakdownEntry {
	key: string;
	cost: number;
	tokens: number;
	unpriced?: true;
}

/** Sum of all reported session usage, including history outside the current branch. */
export function getSessionUsage(entries: readonly SessionEntry[]): UsageTotals {
	const totals = createUsageTotals();
	for (const usage of usageBySource(entries).values()) addUsageTotals(totals, usage);
	return totals;
}

/** Group attributable usage by serving model and aggregate-only receipts by source. */
export function getUsageCostBreakdown(entries: readonly SessionEntry[]): UsageCostBreakdownEntry[] {
	return Array.from(usageBySource(entries), ([key, usage]) => ({
		key,
		cost: usage.cost,
		tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		...(usage.unpriced && { unpriced: usage.unpriced }),
	}))
		.filter((entry) => entry.cost !== 0 || entry.tokens !== 0 || entry.unpriced)
		.sort((a, b) => b.cost - a.cost);
}

const tierReceiptSchema = Type.Object({
	classifier: Type.String({ minLength: 1 }),
	usage: Type.Object({ ...tokenTotals, cost: Type.Object({ total: Type.Number() }) }),
});
const webSearchReceiptSchema = Type.Object({
	provider: Type.String({ pattern: "^[a-z0-9-]{1,64}$" }),
	model: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_./:@-]{1,256}$" })),
	input: Type.Optional(Type.Integer({ minimum: 0 })),
	output: Type.Optional(Type.Integer({ minimum: 0 })),
});

type UsageBucket = UsageTotals & { unpriced?: true };

function usageBySource(entries: readonly SessionEntry[]): Map<string, UsageBucket> {
	const buckets = new Map<string, UsageBucket>();
	const snapshots = new Map<string, UsageTotals>();
	const reports = new Map<string, LegacyReport>();
	const add = (key: string, usage: UsageReceipt) => {
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = createUsageTotals();
			buckets.set(key, bucket);
		}
		addUsageTotals(bucket, usage);
		return bucket;
	};

	for (const entry of entries) {
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				add(`${message.provider}/${message.responseModel ?? message.model}`, message.usage);
			} else if (message.role === "toolResult") {
				if (message.usage) add("Tools/summaries", message.usage);
				readLegacyToolReports(message.toolName, message.details, reports, entry.id);
			}
		} else if (entry.type === "usage") {
			add(`${entry.provider}/${entry.model}`, entry.usage);
		} else if (entry.type === "compaction" || entry.type === "branch_summary") {
			if (entry.usage) add("Tools/summaries", entry.usage);
		} else if (entry.type === "custom") {
			// Custom data comes from extensions or saved transcripts, not typed session receipts.
			if (entry.customType === SUBAGENT_USAGE_ENTRY && Value.Check(subagentUsageSnapshotSchema, entry.data)) {
				snapshots.set(entry.data.workerId, entry.data.usage);
			} else if (entry.customType === "subagent-tier-classification" && Value.Check(tierReceiptSchema, entry.data)) {
				add(entry.data.classifier, entry.data.usage);
			} else if (entry.customType === WEB_SEARCH_USAGE_ENTRY && Value.Check(webSearchReceiptSchema, entry.data)) {
				const { provider, model, input, output } = entry.data;
				const label = model ? `Web search (${provider}/${model})` : "Web search";
				add(label, {
					input: input ?? 0,
					output: output ?? 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				}).unpriced = true;
			}
		} else if (entry.type === "custom_message") {
			readLegacyNotice(entry, reports);
		}
	}
	for (const usage of snapshots.values()) add("Subagents", usage);
	for (const report of reports.values()) {
		if (report.workerId && snapshots.has(report.workerId)) continue;
		for (let i = 0; i < Math.max(report.tools, report.notices); i++) add("Subagents", report.usage);
	}
	return buckets;
}

const reportedRunSchema = Type.Object({
	workerId: Type.Optional(Type.String({ minLength: 1 })),
	taskId: Type.Optional(Type.String()),
	task: Type.Optional(Type.String()),
	messages: Type.Optional(Type.Array(Type.Unknown())),
	usage: usageTotalsSchema,
});
const noticeSchema = Type.Object({
	workerId: Type.String({ minLength: 1 }),
	taskId: Type.Optional(Type.String()),
	result: reportedRunSchema,
});
const resultListSchema = Type.Object({ results: Type.Array(Type.Unknown()) });
const firstMessageSchema = Type.Object({ timestamp: Type.Number() });

interface LegacyReport {
	workerId?: string;
	usage: UsageTotals;
	tools: number;
	notices: number;
}

function readLegacyToolReports(
	toolName: string,
	details: unknown,
	reports: Map<string, LegacyReport>,
	entryId: string,
): void {
	if (toolName !== "subagent" && toolName !== "assign_tasks" && toolName !== "assign_task") return;
	if (!Value.Check(resultListSchema, details)) return;
	for (const [index, result] of details.results.entries()) {
		if (!Value.Check(reportedRunSchema, result)) continue;
		const key = reportKey(result, result.workerId, result.taskId, `${entryId}:${index}`);
		recordLegacyReport(reports, key, result.workerId, result.usage).tools++;
	}
}

function readLegacyNotice(
	entry: Extract<SessionEntry, { type: "custom_message" }>,
	reports: Map<string, LegacyReport>,
) {
	if (entry.customType !== "subagent-result" && entry.customType !== "planning-result") return;
	if (!Value.Check(noticeSchema, entry.details)) return;
	const { workerId, taskId, result } = entry.details;
	if (result.workerId && result.workerId !== workerId) return;
	const key = reportKey(result, workerId, taskId, entry.id);
	recordLegacyReport(reports, key, workerId, result.usage).notices++;
}

function reportKey(
	result: Static<typeof reportedRunSchema>,
	workerId: string | undefined,
	taskId: string | undefined,
	fallback: string,
): string {
	if (!workerId) return fallback;
	// A foreground run can appear both as a tool result and as a notice. Planning's short
	// result has the task ID and usage; subagent copies carry the start of their transcript.
	const first = result.messages?.[0];
	const task = taskId ?? result.task;
	const timestamp = taskId === undefined && Value.Check(firstMessageSchema, first) ? first.timestamp : undefined;
	const { input, output, cacheRead, cacheWrite, cost } = result.usage;
	return JSON.stringify([workerId, task, timestamp, input, output, cacheRead, cacheWrite, cost]);
}

function recordLegacyReport(
	reports: Map<string, LegacyReport>,
	key: string,
	workerId: string | undefined,
	usage: UsageTotals,
): LegacyReport {
	const existing = reports.get(key);
	if (existing) return existing;
	const report = { workerId, usage, tools: 0, notices: 0 };
	reports.set(key, report);
	return report;
}
