import type { ClassifierApi, ClassifierModel } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "./model-runtime.ts";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";
import type { ClassifierMode } from "./settings-manager.ts";

/** Where classifier models are looked up and asked: a session's model runtime, or an extension's model registry. */
export type ClassifierModels = Pick<ModelRuntime, "getAvailableOfType" | "classify"> & {
	readonly classifierMode?: ClassifierMode;
};

export const GEMINI_DECISION_ID = "gemini-decision-1";

export function classifierOverride(): ClassifierMode | undefined {
	const mode = process.env.CREDNE_CLASSIFIER;
	return mode === "gemini" || mode === "jev" || mode === "intelligent" ? mode : undefined;
}

export function classifierMode(saved?: ClassifierMode): ClassifierMode {
	return classifierOverride() ?? saved ?? SETTINGS_DEFAULTS.classifierMode;
}

export async function selectClassifier(
	models: Pick<ClassifierModels, "getAvailableOfType" | "classifierMode">,
	signal: AbortSignal,
	task: "explorer" | "context" | "greppi" | "workflow" | "tier",
): Promise<ClassifierModel<ClassifierApi> | undefined> {
	const mode = classifierMode(models.classifierMode);
	try {
		const available = await models.getAvailableOfType("classifier", mode === "gemini" ? "pool:google" : undefined, {
			signal,
		});
		const jev = available.find((model) => model.api === "typesafe-system-one" && /(^|\/)jev($|-)/i.test(model.id));
		if (mode === "jev") return jev;
		const gemini = available.find(
			(model) =>
				model.provider === "pool:google" && model.id === GEMINI_DECISION_ID && model.api === "typesafe-system-one",
		);
		if (mode === "gemini") return gemini;
		const preferred = task === "explorer" || task === "context" ? (gemini ?? jev) : (jev ?? gemini);
		if (preferred || (task !== "context" && task !== "tier")) return preferred;
		return (
			available.find((model) => model.id.toLowerCase().includes("jev")) ??
			available.find((model) => model.id.toLowerCase() === "gpt-6-luna") ??
			available.find((model) => !model.id.startsWith("gemini-decision-"))
		);
	} catch {
		return undefined;
	}
}
