/**
 * System prompt construction and project context loading
 */

import { getSystemMessageText } from "@earendil-works/pi-ai";
import { MAIN_AGENT_PROMPT, WORKFLOW_GUIDANCE } from "./main-agent-prompt.ts";
import type { Skill } from "./skills.ts";

export type Workflow = keyof typeof WORKFLOW_GUIDANCE;
export const WORKFLOW_NAMES = Object.keys(WORKFLOW_GUIDANCE) as Workflow[];

export interface WorkflowGuidance {
	/** Sections whose opening system text contains only the summary. */
	deferred: readonly Workflow[];
	/** Deferred details to keep visible in the conversation during this run. */
	reminders: readonly Workflow[];
}

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces the default prefix). */
	customPrompt?: string;
	/** Exact full prompt replacement set by a before_agent_start handler. */
	forceSystemPrompt?: string;
	/** Tools to include in prompt. Default: [read, bash, edit, write]. */
	selectedTools?: string[];
	/**
	 * Selected tools whose declarations requests leave out (`prepareLoadout` hidden declarations).
	 * They are reachable only through another tool, so the tool list and rules leave them out too.
	 */
	hiddenTools?: string[];
	/** Undefined keeps all workflow details in the system prompt. */
	workflowGuidance?: WorkflowGuidance;
	/** Optional one-line tool snippets keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** Guideline bullets contributed by each tool, keyed by tool name. */
	toolGuidelines?: Record<string, string[]>;
	/** Additional guideline bullets appended to the default system prompt rules. */
	promptGuidelines?: string[];
	/** Text appended from user configuration before the cwd. */
	appendSystemPrompt?: string;
	/** Additional XML-wrapped prompt sections keyed by tag name. */
	sections?: Record<string, string>;
	/**
	 * XML-wrapped prompt sections keyed by tag name, rendered after the working directory in insertion
	 * order, so they close the prompt. A name cannot be in both `sections` and `closingSections`.
	 */
	closingSections?: Record<string, string>;
	/** Working directory. */
	cwd: string;
	/** Pre-loaded context files. They are not part of the system prompt: the session sends them as a user-level message. */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Loaded skill metadata for extensions; the main prompt does not list skills. */
	skills?: Skill[];
}

export type NormalizedBuildSystemPromptOptions = BuildSystemPromptOptions & {
	selectedTools: string[];
	hiddenTools: string[];
	toolSnippets: Record<string, string>;
	toolGuidelines: Record<string, string[]>;
	promptGuidelines: string[];
	appendSystemPrompt: string;
	sections: Record<string, string>;
	closingSections: Record<string, string>;
	contextFiles: Array<{ path: string; content: string }>;
	skills: Skill[];
};

/**
 * Ordered system prompt sections, keyed by name. `preamble` is untagged text; every other
 * section is wrapped in a tag of the same name so the model can match later updates to it.
 * These become `SystemMessage.sections` in the transcript.
 */
export type SystemPromptSections = Record<string, string>;

const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;
/** Normalize prompt input into the mutable, collection-complete shape exposed to extensions. */
export function normalizeBuildSystemPromptOptions(input: BuildSystemPromptOptions): NormalizedBuildSystemPromptOptions {
	return {
		customPrompt: input.customPrompt,
		forceSystemPrompt: input.forceSystemPrompt,
		selectedTools: [...(input.selectedTools ?? ["read", "bash", "edit", "write"])],
		hiddenTools: [...(input.hiddenTools ?? [])],
		workflowGuidance: input.workflowGuidance,
		toolSnippets: { ...(input.toolSnippets ?? {}) },
		toolGuidelines: Object.fromEntries(
			Object.entries(input.toolGuidelines ?? {}).map(([name, guidelines]) => [name, [...guidelines]]),
		),
		promptGuidelines: [...(input.promptGuidelines ?? [])],
		appendSystemPrompt: input.appendSystemPrompt ?? "",
		sections: { ...(input.sections ?? {}) },
		closingSections: { ...(input.closingSections ?? {}) },
		cwd: input.cwd,
		contextFiles: (input.contextFiles ?? []).map((file) => ({ ...file })),
		skills: (input.skills ?? []).map((skill) => ({ ...skill })),
	};
}

function buildRules(
	selectedTools: string[],
	toolGuidelines: Record<string, string[]>,
	promptGuidelines: string[],
): string {
	const rules: string[] = [];
	const seen = new Set<string>();
	const addRule = (rule: string): void => {
		const normalized = rule.trim();
		if (!normalized || seen.has(normalized)) return;
		seen.add(normalized);
		rules.push(normalized);
	};

	const hasBash = selectedTools.includes("bash");
	const hasPowerShell = selectedTools.includes("powershell");
	const hasGrep = selectedTools.includes("grep");
	const hasFind = selectedTools.includes("find");
	const hasLs = selectedTools.includes("ls");

	if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
		if (hasBash && hasPowerShell) {
			addRule("Use bash or PowerShell for file operations like listing, searching, and finding files");
		} else if (hasPowerShell) {
			addRule("Use PowerShell for file operations like listing, searching, and finding files");
		} else {
			addRule("Use bash for file operations like listing, searching, and finding files");
		}
	}

	for (const name of selectedTools) {
		for (const rule of toolGuidelines[name] ?? []) addRule(rule);
	}
	for (const rule of promptGuidelines) addRule(rule);
	return rules.map((rule) => `* ${rule}`).join("\n");
}

/** Wrap a named section exactly as it appears in a recorded system message. */
export function renderSystemPromptSection(name: string, content: string): string {
	return `<${name}>\n${content}\n</${name}>`;
}

/** Build the ordered, independently replaceable sections of the structured system prompt. */
export function buildSystemPromptSections(input: BuildSystemPromptOptions): SystemPromptSections {
	const options = normalizeBuildSystemPromptOptions(input);
	const {
		customPrompt,
		selectedTools,
		hiddenTools,
		toolGuidelines,
		promptGuidelines,
		appendSystemPrompt,
		sections: customSections,
		closingSections,
		cwd,
	} = options;

	for (const name of [...Object.keys(customSections), ...Object.keys(closingSections)]) {
		if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || name === "preamble") {
			throw new Error(`Invalid system prompt section name: ${name}`);
		}
	}
	const sharedName = Object.keys(closingSections).find((name) => Object.hasOwn(customSections, name));
	if (sharedName) throw new Error(`System prompt section ${sharedName} is both a section and a closing section`);

	const declaredTools = selectedTools.filter((name) => !hiddenTools.includes(name));
	const promptSections: Record<string, string> = {};
	if (customPrompt) {
		promptSections.preamble = customPrompt;
	} else {
		promptSections.preamble = MAIN_AGENT_PROMPT.preamble;
		const rules = buildRules(declaredTools, toolGuidelines, promptGuidelines);
		if (rules) promptSections.rules = `# Tool Guidelines\n\n${rules}`;
		if (declaredTools.includes("bash") || declaredTools.includes("powershell"))
			promptSections.shell_commands = MAIN_AGENT_PROMPT.shell(declaredTools);
		for (const name of WORKFLOW_NAMES) {
			if (declaredTools.includes(WORKFLOW_GUIDANCE[name].tool)) promptSections[name] = MAIN_AGENT_PROMPT[name];
		}
	}

	if (appendSystemPrompt) promptSections.addendum = appendSystemPrompt;
	for (const [name, content] of Object.entries(customSections)) {
		if (content) promptSections[name] = content;
	}
	// The planning extension also contributes the default section. A custom section stays opaque.
	if (options.workflowGuidance && !customPrompt) {
		for (const name of options.workflowGuidance.deferred) {
			if (promptSections[name] === MAIN_AGENT_PROMPT[name]) promptSections[name] = WORKFLOW_GUIDANCE[name].summary;
		}
	}
	promptSections.cwd = cwd.replace(/\\/g, "/");
	for (const [name, content] of Object.entries(closingSections)) {
		if (content) promptSections[name] = content;
	}

	const sections: SystemPromptSections = { preamble: promptSections.preamble };
	for (const [name, content] of Object.entries(promptSections)) {
		if (name !== "preamble") sections[name] = renderSystemPromptSection(name, content);
	}
	return sections;
}

/**
 * The complete prompt state for `input`. A forced prompt is opaque and lives in `content`
 * with no sections; otherwise `content` is empty and the structured sections carry the prompt.
 */
export function buildSystemPromptState(input: BuildSystemPromptOptions): {
	content: string;
	sections?: SystemPromptSections;
} {
	if (input.forceSystemPrompt !== undefined) return { content: input.forceSystemPrompt };
	return { content: "", sections: buildSystemPromptSections(input) };
}

/** Build the system prompt text, rendered exactly as the transcript's system message replays it. */
export function buildSystemPrompt(input: BuildSystemPromptOptions): string {
	return getSystemMessageText({ role: "system", ...buildSystemPromptState(input), timestamp: 0 });
}

/**
 * Diff the sections the model currently has (replayed from the transcript, so never null)
 * against the desired ones. Returns a `SystemMessage.sections` patch, or undefined when
 * nothing changed.
 */
export function diffSystemPromptSections(
	previous: Record<string, string | null>,
	current: SystemPromptSections,
): Record<string, string | null> | undefined {
	const patch: Record<string, string | null> = {};
	for (const [name, text] of Object.entries(current)) {
		if (previous[name] !== text) patch[name] = text;
	}
	for (const name of Object.keys(previous)) {
		if (current[name] === undefined) patch[name] = null;
	}
	return Object.keys(patch).length > 0 ? patch : undefined;
}
