// Shared model family aliases such as "sol" for normal selection, subagent dispatch and the /model view.
import type { Api, Model } from "@earendil-works/pi-ai";
import aliases from "./model-aliases.json" with { type: "json" };

/** A vendor alias names a family independently of the versions an account serves. */
export type ModelAliasRow = (typeof aliases)[number];

interface ParsedModelId {
	/** The non-numeric words of the ID, joined, so `gpt-6.2-astra` and `gpt-6.3-astra` share one family. */
	family: string;
	version: number[];
	snapshot?: string;
}

/** The alias rows in file order. */
export const modelAliasRows: readonly ModelAliasRow[] = aliases;

const rowsByFamily = new Map(aliases.map((row) => [row.family, row]));

/** Returns the latest model of the family that the first supported alias row names, matching on model ID only. */
export function resolveModelAlias(alias: string, models: readonly Model<Api>[]): Model<Api> | undefined {
	const query = alias.toLowerCase();
	return findAliasTarget((row) => row.alias === query, models);
}

/**
 * Like resolveModelAlias, but only rows of one provider's family: an alias such as "flash" names a model per provider.
 * Accepts any items with a model ID, such as a broker account's models, and returns the matching item.
 */
export function resolveProviderAlias<T extends { id: string }>(
	provider: string,
	alias: string,
	models: readonly T[],
): T | undefined {
	const query = alias.toLowerCase();
	return findAliasTarget((row) => row.provider === provider && row.alias === query, models);
}

/**
 * Returns the highest version of this family. Among equal items, the first one wins.
 */
export function resolveAliasRow<T extends { id: string }>(row: ModelAliasRow, models: readonly T[]): T | undefined {
	let best: { item: T; parsed: ParsedModelId } | undefined;
	for (const item of models) {
		const parsed = parseModelId(item.id);
		if (parsed.family !== row.family) continue;
		if (!best || isNewer(parsed, best.parsed)) best = { item, parsed };
	}
	return best?.item;
}

/** Resolve every picker row in one pass over the account's catalog. */
export function latestModelsByFamily(models: readonly Model<Api>[]): Map<string, Model<Api>> {
	const latest = new Map<string, Model<Api>>();
	const versions = new Map<string, ParsedModelId>();
	for (const model of models) {
		const parsed = parseModelId(model.id);
		const best = versions.get(parsed.family);
		if (best && !isNewer(parsed, best)) continue;
		versions.set(parsed.family, parsed);
		latest.set(parsed.family, model);
	}
	return latest;
}

/** Returns the alias row whose family the model ID belongs to. */
export function findAliasRowOfModel(modelId: string): ModelAliasRow | undefined {
	return rowsByFamily.get(parseModelId(modelId).family);
}

function findAliasTarget<T extends { id: string }>(
	isRow: (row: ModelAliasRow) => boolean,
	models: readonly T[],
): T | undefined {
	for (const row of aliases) {
		if (!isRow(row)) continue;
		const target = resolveAliasRow(row, models);
		if (target) return target;
	}
	return undefined;
}

/**
 * Separate compact and ISO snapshot dates before parsing numeric version parts.
 * Mixed words such as `gpt-4o` and `o3` retain their digits.
 */
function parseModelId(id: string): ParsedModelId {
	const words: string[] = [];
	const version: number[] = [];
	const date = /-(\d{4})-?(\d{2})-?(\d{2})$/.exec(id);
	const snapshot = date && date[1] + date[2] + date[3];
	for (const token of (date ? id.slice(0, date.index) : id).toLowerCase().split(/[-.]/)) {
		if (/^v?\d+$/.test(token)) version.push(Number(token.replace("v", "")));
		else words.push(token);
	}
	return { family: words.join("-"), version, snapshot: snapshot ?? undefined };
}

/** Whether `candidate` beats `best`: a higher version, or the undated ID of an equal version. */
function isNewer(candidate: ParsedModelId, best: ParsedModelId): boolean {
	const difference = compareVersions(candidate.version, best.version);
	if (difference !== 0) return difference > 0;
	return best.snapshot !== undefined && (candidate.snapshot === undefined || candidate.snapshot > best.snapshot);
}

/** Compares numeric tuples part by part; on a shared prefix the longer tuple is higher. */
function compareVersions(left: readonly number[], right: readonly number[]): number {
	const shared = Math.min(left.length, right.length);
	for (let index = 0; index < shared; index++) {
		if (left[index] !== right[index]) return left[index] - right[index];
	}
	return left.length - right.length;
}
