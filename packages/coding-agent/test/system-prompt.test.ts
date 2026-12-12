import { describe, expect, test } from "vitest";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { buildSystemPrompt, buildSystemPromptSections } from "../src/core/system-prompt.ts";

const testSkill: Skill = {
	name: "test-skill",
	description: "A test skill.",
	filePath: "/skills/test-skill/SKILL.md",
	baseDir: "/skills/test-skill",
	sourceInfo: createSyntheticSourceInfo("/skills/test-skill/SKILL.md", { source: "test" }),
	disableModelInvocation: false,
};

describe("buildSystemPrompt", () => {
	test("leaves only the base instructions and workspace when no tools are declared", () => {
		const sections = buildSystemPromptSections({ cwd: "/tmp", selectedTools: [] });
		expect(Object.keys(sections)).toEqual(["preamble", "cwd"]);
		expect(sections.preamble).toContain("**File References**");
		expect(sections.preamble).not.toMatch(/`(?:edit|write|subagent|enter_plan_mode)`/);
	});

	describe("prompt structure", () => {
		test("keeps the default and custom prompt prefixes exact", () => {
			const defaultPrompt = buildSystemPrompt({ cwd: "/tmp", selectedTools: [], contextFiles: [], skills: [] });
			const customPrompt = buildSystemPrompt({
				customPrompt: "You are Exact.",
				cwd: "/tmp",
				selectedTools: [],
				contextFiles: [],
				skills: [],
			});

			expect(defaultPrompt.startsWith("You are a coding agent running in Credne,")).toBe(true);
			expect(customPrompt.startsWith("You are Exact.\n\n<cwd>")).toBe(true);
		});

		test("preserves an exact forced prompt without sections", () => {
			expect(buildSystemPrompt({ forceSystemPrompt: "exact", cwd: "/tmp" })).toBe("exact");
		});

		test("maps appended instructions to a stable section and leaves the context files out", () => {
			const prompt = buildSystemPrompt({
				customPrompt: "You are Exact.",
				appendSystemPrompt: "Additional instructions.",
				contextFiles: [{ path: "/tmp/AGENTS.md", content: "Project instructions." }],
				selectedTools: [],
				skills: [],
				cwd: "/tmp",
			});

			expect(prompt).toBe(
				"You are Exact.\n\n<addendum>\nAdditional instructions.\n</addendum>\n\n<cwd>\n/tmp\n</cwd>",
			);
		});
	});

	describe("default tools", () => {
		test("does not repeat tool descriptions in the system prompt", () => {
			const prompt = buildSystemPrompt({
				toolSnippets: {
					read: "Read file contents",
					bash: "Execute bash commands",
					edit: "Make surgical edits",
					write: "Create or overwrite files",
				},
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toBe(buildSystemPrompt({ cwd: process.cwd() }));
		});

		test.each([
			[["powershell"], "Use PowerShell for file operations"],
			[["bash", "powershell"], "Use bash or PowerShell for file operations"],
		] as const)("uses shell-specific guidance for %j", (selectedTools, expected) => {
			const prompt = buildSystemPrompt({
				selectedTools: [...selectedTools],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain(expected);
		});

		test("includes optional instructions only for declared capabilities", () => {
			const selectedTools = ["bash", "enter_plan_mode", "subagent"];
			const sections = buildSystemPromptSections({ cwd: "/tmp", selectedTools });
			expect(Object.keys(sections)).toEqual(["preamble", "rules", "shell_commands", "planning", "subagents", "cwd"]);
			expect(sections.planning).toContain("enter_plan_mode");
			expect(sections.planning).not.toContain("create_plan");
			expect(sections.subagents).toContain("background: true");
			expect(sections.subagents).not.toMatch(/background=false|<example>|send_agent_message/);
			expect(sections.preamble).not.toMatch(/<tools>|<docs>|<example>/);
			for (const hidden of selectedTools) {
				const visible = selectedTools.filter((name) => name !== hidden);
				expect(buildSystemPromptSections({ cwd: "/tmp", selectedTools, hiddenTools: [hidden] })).toEqual(
					buildSystemPromptSections({ cwd: "/tmp", selectedTools: visible }),
				);
			}
		});
	});

	test("keeps extension metadata out of the prompt while including the active tool's instructions", () => {
		const prompt = buildSystemPrompt({
			selectedTools: ["dynamic_tool"],
			toolSnippets: { dynamic_tool: "Run dynamic test behavior" },
			toolGuidelines: { dynamic_tool: ["Use dynamic_tool for project summaries."] },
			cwd: "/tmp",
		});
		expect(prompt).toContain("Use dynamic_tool for project summaries.");
		expect(prompt).not.toContain("Run dynamic test behavior");
	});

	describe("prompt guidelines", () => {
		test("appends promptGuidelines to default guidelines", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read", "dynamic_tool"],
				promptGuidelines: ["Use dynamic_tool for project summaries."],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("* Use dynamic_tool for project summaries.");
		});

		test("deduplicates and trims promptGuidelines", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["read", "dynamic_tool"],
				promptGuidelines: ["Use dynamic_tool for summaries.", "  Use dynamic_tool for summaries.  ", "   "],
				contextFiles: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt.match(/\* Use dynamic_tool for summaries\./g)).toHaveLength(1);
		});
	});

	describe("skills", () => {
		test.each([
			{ name: "default prompt", customPrompt: undefined },
			{ name: "custom prompt", customPrompt: "Custom system prompt" },
		])("keeps skill metadata out of the $name with or without a reader", ({ customPrompt }) => {
			for (const selectedTools of [["bash"], ["read"], ["write"]]) {
				const options = { customPrompt, selectedTools, cwd: "/tmp" };
				expect(buildSystemPrompt({ ...options, skills: [testSkill] })).toBe(buildSystemPrompt(options));
			}
		});
	});

	// #10343
	describe("hidden tools", () => {
		const build = (hiddenTools: string[]) =>
			buildSystemPrompt({
				selectedTools: ["read", "bash", "run"],
				hiddenTools,
				toolSnippets: { read: "Read files", bash: "Run commands", run: "Run a task" },
				toolGuidelines: { read: ["Use read for files."], run: ["Prefer run."] },
				contextFiles: [],
				skills: [testSkill],
				cwd: process.cwd(),
			});

		test("omits hidden tool guidance and keeps the visible tool's rules", () => {
			const prompt = build(["read", "bash"]);
			expect(prompt).not.toContain("<tools>");
			expect(prompt).not.toContain("Use read for files.");
			expect(prompt).not.toContain("Use bash for file operations");
			expect(prompt).toContain("* Prefer run.");
			expect(build(["read"])).toContain("Use bash for file operations");
			expect(build([])).toContain("Use read for files.");
		});
	});
});
