// Select workflow details for the opening system prompt and deliver deferred details once per visible branch.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type ClassifierBoolQuestion, type ClassifierResult, getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { type ClassifierModels, selectClassifier } from "./classifier-selection.ts";
import { MAIN_AGENT_PROMPT, WORKFLOW_GUIDANCE } from "./main-agent-prompt.ts";
import type { CustomMessage } from "./messages.ts";
import {
	type NormalizedBuildSystemPromptOptions,
	renderSystemPromptSection,
	WORKFLOW_NAMES,
	type Workflow,
	type WorkflowGuidance,
} from "./system-prompt.ts";

// Claude Code tool-description-taskcreate and system-prompt-subagent-delegation-cost-guidance.
// TypeSafe primitives/noul: independent judgments over the same request, with concrete alternatives.
const questions: Record<Workflow, ClassifierBoolQuestion> = {
	planning: {
		type: "bool",
		instructions: "Does the user in `request` need multiple steps tracked?",
		criteria: {
			true: "The user wants an explicit plan or asks to execute a complex task with distinct steps.",
			false: "The user asks for information or a single concrete action.",
		},
	},
	subagents: {
		type: "bool",
		instructions: "Does `request` involve work for a second agent?",
		criteria: {
			true: "The user asks for another agent, describes independent jobs or needs broad investigation across the codebase.",
			false: "One agent can handle a known lookup, sequential work or a plan. The user may explicitly want the assistant to work alone.",
		},
	},
};

const messageType = "core:workflow-guidance";

/**
 * Only a confident no defers a detail. A missing classifier keeps the full prefix in a new session.
 * On a branch already using the short prefix, a failure supplies the details as reminders instead.
 */
export async function selectWorkflowGuidance(
	request: string | undefined,
	options: NormalizedBuildSystemPromptOptions,
	messages: AgentMessage[],
	models: ClassifierModels,
	onResult: (result: ClassifierResult) => void,
	parentSignal?: AbortSignal,
): Promise<WorkflowGuidance | undefined> {
	if (options.customPrompt !== undefined || options.forceSystemPrompt !== undefined) return;
	const available = WORKFLOW_NAMES.filter((name) => hasWorkflow(options, name));
	if (!available.length) return;

	// The broker folds system patches into the head. Each section keeps its original length,
	// even if another tool appears later or a session resumes with a different account.
	const sections = getCurrentSystemMessage(messages)?.sections;
	const deferred: Workflow[] = [];
	const reminders: Workflow[] = [];
	const missing: Workflow[] = [];
	for (const name of available) {
		const section = sections?.[name];
		if (section && section !== renderSystemPromptSection(name, WORKFLOW_GUIDANCE[name].summary)) continue;
		if (hasReminder(messages, name)) {
			deferred.push(name);
			reminders.push(name);
		} else {
			if (section) deferred.push(name);
			missing.push(name);
		}
	}
	if (missing.length && request?.trim()) {
		const omitted = await classifyDeferrals(request, missing, models, onResult, parentSignal);
		for (const name of missing) {
			if (deferred.includes(name)) {
				if (!omitted.includes(name)) reminders.push(name);
			} else if (omitted.includes(name)) deferred.push(name);
		}
	}
	return { deferred, reminders };
}

async function classifyDeferrals(
	request: string,
	missing: Workflow[],
	models: ClassifierModels,
	onResult: (result: ClassifierResult) => void,
	parentSignal?: AbortSignal,
): Promise<Workflow[]> {
	// One short request at a user boundary, never one per tool call. Only the user's text leaves the session.
	const timeout = AbortSignal.timeout(1_000);
	const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
	const classifier = await selectClassifier(models, signal, "workflow");
	if (!classifier) return [];
	const result = await models.classify(
		classifier,
		{
			// A long paste can end with the actual request or a correction.
			state: {
				request: (request.length > 2_048
					? `${request.slice(0, 1_024)}\n...\n${request.slice(-1_019)}`
					: request
				).toWellFormed(),
			},
			questions: Object.fromEntries(missing.map((name) => [name, questions[name]])),
		},
		{ signal },
	);
	onResult(result);
	if (result.stopReason !== "stop") return [];
	return missing.filter((name) => {
		const answer = result.answers[name];
		// An absent, malformed or uncertain wire answer cannot justify omitting guidance.
		return answer?.type === "bool" && answer.probability >= 0 && answer.probability < 0.3;
	});
}

/** Restore selected reminders if compaction removed them. No classification is needed between tool calls. */
export function workflowReminders(
	options: NormalizedBuildSystemPromptOptions,
	messages: AgentMessage[],
): CustomMessage[] {
	return (options.workflowGuidance?.reminders ?? [])
		.filter((name) => hasWorkflow(options, name) && !hasReminder(messages, name))
		.map((name) => ({
			role: "custom",
			customType: messageType,
			content: `<system-reminder>\n${WORKFLOW_GUIDANCE[name].details}\n</system-reminder>`,
			details: name,
			display: false,
			timestamp: Date.now(),
		}));
}

function hasWorkflow(options: NormalizedBuildSystemPromptOptions, name: Workflow): boolean {
	const { tool } = WORKFLOW_GUIDANCE[name];
	return (
		options.selectedTools.includes(tool) &&
		!options.hiddenTools.includes(tool) &&
		!options.closingSections[name] &&
		(options.sections[name] === undefined || options.sections[name] === MAIN_AGENT_PROMPT[name])
	);
}

function hasReminder(messages: AgentMessage[], name: Workflow): boolean {
	return messages.some(
		(message) => message.role === "custom" && message.customType === messageType && message.details === name,
	);
}
