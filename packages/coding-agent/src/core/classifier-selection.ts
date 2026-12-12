// Picks the classifier model the harness asks its own questions: how demanding a task is, whether a context file relates to a prompt.
import type { ClassifierApi, ClassifierModel } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "./model-runtime.ts";

/** Where classifier models are looked up and asked: a session's model runtime, or an extension's model registry. */
export type ClassifierModels = Pick<ModelRuntime, "getAvailableOfType" | "classify">;

const lunaClassifierId = "gpt-6-luna";

/** The available classifier model to use: a Jev model, then `gpt-6-luna`, then any other; undefined when none is available. */
export async function selectClassifier(
	models: Pick<ClassifierModels, "getAvailableOfType">,
	signal: AbortSignal,
): Promise<ClassifierModel<ClassifierApi> | undefined> {
	try {
		const available = await models.getAvailableOfType("classifier", undefined, { signal });
		return available.toSorted((a, b) => classifierRank(a) - classifierRank(b))[0];
	} catch {
		// A credential lookup that fails or runs into the deadline means no classifier for this call.
		return undefined;
	}
}

function classifierRank(model: ClassifierModel<ClassifierApi>): number {
	const id = model.id.toLowerCase();
	if (id.includes("jev")) return 0;
	return id === lunaClassifierId ? 1 : 2;
}
