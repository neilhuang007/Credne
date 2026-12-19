import type { InlineExtension } from "../core/extensions/types.ts";
import accountsExtension, { type AccountModelLookup } from "./accounts/index.ts";
import codemodeExtension from "./codemode/index.ts";
import compactExtension from "./compact/index.ts";
import contextUpkeepExtension from "./context-upkeep/index.ts";
import llamaExtension from "./llama/index.ts";
import mcpExtension from "./mcp/index.ts";
import planningExtension from "./planning/index.ts";
import subagentExtension from "./subagent/index.ts";
import toolSearchExtension from "./tool-search/index.ts";
import webFetchExtension from "./web-fetch/index.ts";
import webSearchExtension from "./web-search/index.ts";

/** First-party model providers used by Credne's CLI and headless SDK. */
export function getBuiltInModelExtensions(agentDir?: string, lookup?: AccountModelLookup): InlineExtension[] {
	return [
		{ name: "llama.cpp", factory: llamaExtension, builtin: true },
		{ name: "accounts", factory: (pi) => accountsExtension(pi, agentDir, lookup), builtin: true },
	];
}

export const builtInToolExtensions: InlineExtension[] = [
	{ name: "web-search", factory: webSearchExtension, replaceable: true, builtin: true },
	{ name: "web-fetch", factory: webFetchExtension, replaceable: true, builtin: true },
	{ name: "planning", factory: planningExtension, builtin: true },
	{ name: "compact", factory: compactExtension, builtin: true },
	{ name: "context-upkeep", factory: contextUpkeepExtension, builtin: true },
	{ name: "subagent", factory: subagentExtension, replaceable: true, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
];
