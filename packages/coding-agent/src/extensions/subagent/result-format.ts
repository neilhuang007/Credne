import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { cacheHitRate, getFinalOutput, type SingleResult, type UsageStats } from "./runner.ts";

export function notifyWorkerResult(pi: ExtensionAPI, result: SingleResult, workerId: string): void {
	const usage = formatUsageStats(result.usage, result.model);
	pi.sendMessage(
		{
			customType: "subagent-result",
			display: true,
			content: `Subagent ${workerId} (${result.agent}): ${result.status}\n\n${getResultOutput(result)}${usage ? `\n\nUsage: ${usage}` : ""}`,
			details: { workerId, result },
		},
		{ deliverAs: "followUp", triggerTurn: true },
	);
}

export function getResultOutput(result: SingleResult): string {
	const output = isFailedResult(result)
		? getFailureEvidence(result)
		: getFinalOutput(result.messages) || "(no output)";
	return result.workerId ? `Worker ${result.workerId}\n${output}` : output;
}

export function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};
	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

export function formatUsageStats(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.input + usage.cacheRead + usage.cacheWrite > 0) {
		const first = usage.firstCacheHitRate === undefined ? "" : ` (first ${formatPercent(usage.firstCacheHitRate)})`;
		parts.push(`CH${formatPercent(cacheHitRate(usage))}${first}`);
	}
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatPercent(rate: number): string {
	return `${(rate * 100).toFixed(1)}%`;
}
