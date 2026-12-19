import { APP_NAME, USES_BROKER_AUTH } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{
		name: "model",
		description: USES_BROKER_AUTH ? "Select a model by family or account" : "Select model (opens selector UI)",
		argumentHint: "<provider/model>",
	},
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "thinking", description: "Set thinking level", argumentHint: "<level>" },
	{ name: "effort", description: "Set reasoning effort level", argumentHint: "<level>" },
	{ name: "fast", description: "Toggle Fast mode for supported OpenAI models in this session" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "export", description: "Export session (HTML default; .jsonl or .jsonl.zst for active branch)" },
	{ name: "import", description: "Import a .jsonl or .jsonl.zst session, preserving its ID and working directory" },
	{ name: "share", description: "Share session via a Radius artifact or a GitHub gist" },
	{ name: "bug", description: "Report a bug to the Pi developers", argumentHint: "<description>" },
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "diff", description: "Toggle the side panel with changed files and their diffs" },
	{ name: "dictate", description: "Dictate into the prompt with a local speech model" },
	{ name: "translate", description: "Show or set the dictation output language", argumentHint: "[language | cancel]" },
	{ name: "changelog", description: "Show changelog entries" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{
		name: "login",
		description: USES_BROKER_AUTH ? "See /accounts to add accounts" : "Configure provider authentication",
		argumentHint: USES_BROKER_AUTH ? undefined : "<provider>",
	},
	{
		name: "logout",
		description: USES_BROKER_AUTH ? "See /accounts to remove accounts" : "Remove provider authentication",
	},
	{ name: "new", description: "Start a new session" },
	{ name: "compact", description: "Manually compact the session context" },
	{ name: "resume", description: "Resume another session" },
	{ name: "continue", description: "Background foreground workers, or continue the last interrupted or failed turn" },
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files" },
	{ name: "quit", description: `Quit ${APP_NAME}` },
];
