// Groups /model choices into sections: one row per model alias under its vendor, and one section per local provider.
import { type Api, type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import { getPinnedAccountModels } from "../../core/model-selection.ts";
import { ACCOUNT_PROVIDER_PREFIX, accountProviderId, isBrokerProvider } from "../../extensions/accounts/catalog.ts";
import type { AccountProviderSpec } from "../../extensions/accounts/provider.ts";
import { findAliasRowOfModel, latestModelsByFamily, modelAliasRows } from "../../extensions/subagent/model-aliases.ts";

export interface ModelSectionRow {
	model: Model<Api>;
	/** The alias the row stands for. Rows without one are shown by model ID. */
	alias?: string;
	/** The row stands for the current model: the model itself, or the alias of the current model's family. */
	isCurrent: boolean;
}

export interface ModelSection {
	/** Stable across catalog refreshes, so a section keeps its fold state. */
	key: string;
	title: string;
	rows: ModelSectionRow[];
}

const vendorTitles: Record<string, string> = {
	anthropic: "Claude",
	openai: "ChatGPT / OpenAI",
	xai: "xAI",
	meta: "Meta",
	deepseek: "DeepSeek",
	google: "Google",
};

/**
 * Sections in a stable order: vendors in alias file order, then providers in the order of `choices`. An alias row
 * resolves to its family's latest model on the pinned account when served there, or among `choices` otherwise.
 * Broker models no alias covers stay out, except `currentModel`, which is listed by ID so the selection is visible.
 * A current broker model of an aliased family marks its alias row instead, even when the alias resolves to another
 * version. `choices` is the order of preference when equal IDs are served by several providers.
 */
export function buildModelSections(
	choices: readonly Model<Api>[],
	currentModel: Model<Api> | undefined,
	getProviderName: (provider: string) => string | undefined,
): ModelSection[] {
	const sections = new Map<string, ModelSection>();
	const providerSection = (provider: string) =>
		getSection(sections, `provider:${provider}`, getProviderName(provider) ?? provider);
	const listed = new Set<Model<Api>>();
	const pinned = latestModelsByFamily(getPinnedAccountModels(choices, currentModel?.provider));
	const latest = latestModelsByFamily(choices);
	const current = choices.find((model) => modelsAreEqual(currentModel, model));
	// The current model is among `choices`, so its family's alias row always resolves and is listed below.
	const currentAliasRow = current && isBrokerProvider(current.provider) ? findAliasRowOfModel(current.id) : undefined;
	for (const row of modelAliasRows) {
		const model = pinned.get(row.family) ?? latest.get(row.family);
		if (!model) continue;
		listed.add(model);
		const isCurrent = model === current || row === currentAliasRow;
		getSection(sections, `vendor:${row.provider}`, vendorTitle(row.provider)).rows.push({
			model,
			alias: row.alias,
			isCurrent,
		});
	}

	if (current && !listed.has(current) && !currentAliasRow) {
		listed.add(current);
		providerSection(current.provider).rows.unshift({ model: current, isCurrent: true });
	}

	for (const model of choices) {
		if (listed.has(model) || isBrokerProvider(model.provider)) continue;
		providerSection(model.provider).rows.push({ model, isCurrent: false });
	}
	return [...sections.values()];
}

export function buildAccountModelSections(
	available: readonly Model<Api>[],
	source: ModelSection | Model<Api>,
	currentModel: Model<Api> | undefined,
	getProvider: (id: string) => Pick<AccountProviderSpec, "name" | "poolAccounts"> | undefined,
): ModelSection[] {
	const targets = "rows" in source ? source.rows.map((row) => row.model) : [source];
	const selected = "rows" in source ? undefined : source;
	const pinned = selected?.provider.startsWith(ACCOUNT_PROVIDER_PREFIX) ? selected.provider : undefined;
	const members = selected && !pinned ? getProvider(selected.provider)?.poolAccounts : undefined;
	const memberIds = members && new Set(members.map((member) => accountProviderId(member.id)));
	const families = new Set(targets.map((model) => findAliasRowOfModel(model.id) ?? model.id));
	const accounts = new Map<string, ModelSection>();
	for (const model of available) {
		const { provider } = model;
		if (!provider.startsWith(ACCOUNT_PROVIDER_PREFIX) || (pinned && provider !== pinned)) continue;
		if (memberIds && !memberIds.has(provider)) continue;
		const section = getSection(accounts, provider, getProvider(provider)?.name ?? provider);
		section.rows.push({ model, isCurrent: modelsAreEqual(currentModel, model) });
	}
	return [...accounts.values()].filter(
		(section) => pinned || section.rows.some(({ model }) => families.has(findAliasRowOfModel(model.id) ?? model.id)),
	);
}

function getSection(sections: Map<string, ModelSection>, key: string, title: string): ModelSection {
	const existing = sections.get(key);
	if (existing) return existing;
	const section: ModelSection = { key, title, rows: [] };
	sections.set(key, section);
	return section;
}

function vendorTitle(vendor: string): string {
	return vendorTitles[vendor] ?? vendor;
}
