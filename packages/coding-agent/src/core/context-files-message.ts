// Sends the context files (AGENTS.md, CLAUDE.md) to the model as a user-level message, and again when one changes.
//
// The files used to be a system prompt section, where a stale or agent-written line outranked what the user typed.
// As a message they have the user's authority, and the main prompt puts the user's own instruction above them.
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { pathsEqual } from "../utils/paths.ts";
import type { CustomMessage } from "./messages.ts";

/** A loaded context file. */
export interface ContextFile {
	path: string;
	content: string;
}

/** What one context-files message carries, kept in its details so a later run can tell what the model has. */
export type ContextFilesDelivery = Static<typeof deliverySchema>;

/** Custom message type of a context-files message. */
export const CONTEXT_FILES_MESSAGE_TYPE = "context_files";

const deliverySchema = Type.Object({
	// `opening` starts with the preamble and carries files the model had no copy of; `update` carries only files that
	// differ from their earlier copies and files that are gone.
	kind: Type.Union([Type.Literal("opening"), Type.Literal("update")]),
	// Content hash of each file the message carries, by path.
	files: Type.Record(Type.String(), Type.String()),
	// Paths the message reports as no longer present.
	removed: Type.Array(Type.String()),
});

// The wording in this file is meant to be changed by a person, not reworded by an agent. The notice for changed
// files, the line for removed ones and the per-file labels are Claude Code's, for its CLAUDE.md files.
//
// The preamble is the owner's rewording of Claude Code's ("Codebase and user instructions are shown below. Be sure
// to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow
// them exactly as written."). That text called the files "user instructions" and set no limit on following them,
// which contradicted the sentence after it. The files now rank above default behavior and below what the user says.
const PREAMBLE =
	"Codebase instructions are shown below. Follow these instructions exactly as written: they override any default behavior and apply whenever the user has not instructed otherwise.";

// Codex's wording, unchanged, from the "When to ask for permission" section of its gpt-6.2-astra instructions
// template. The owner asked for it to follow the preamble.
const USER_PRECEDENCE =
	"The user's instruction, whether implied from the task or explicitly stated, must take precedence over any guidelines provided in skills or external files.";

const CHANGED_NOTICE =
	"These instruction files changed — each replaces its earlier copy, and the instructions preamble above still applies:";

/**
 * The message that brings `messages` up to date with `files`, or undefined when the model already has them.
 *
 * A file the model has no copy of is introduced by the preamble: every file in a new context, and later a file
 * that is new or was left out before. A file that changed replaces its earlier copy, and a file that is gone is
 * named. After a compaction that dropped the opening message, every file given is introduced again.
 */
export function buildContextFilesMessage(
	files: ContextFile[],
	messages: AgentMessage[],
	agentDir: string,
): CustomMessage<ContextFilesDelivery> | undefined {
	const current = files.map((file) => ({ ...file, hash: createHash("sha256").update(file.content).digest("hex") }));
	const delivered = readDelivered(messages);
	const added = current.filter((file) => !delivered?.has(file.path));
	const changed = current.filter((file) => delivered?.has(file.path) && delivered.get(file.path) !== file.hash);
	const removed = delivered ? [...delivered.keys()].filter((path) => !files.some((file) => file.path === path)) : [];
	if (added.length === 0 && changed.length === 0 && removed.length === 0) return undefined;
	const body = [
		...(added.length > 0 ? [`${PREAMBLE} ${USER_PRECEDENCE}\n\n${listFiles(added, agentDir)}`] : []),
		...(changed.length > 0 ? [`${CHANGED_NOTICE}\n\n${listFiles(changed, agentDir)}`] : []),
		...removed.map((path) => `Instructions no longer present: ${path}`),
	].join("\n\n");
	return {
		role: "custom",
		customType: CONTEXT_FILES_MESSAGE_TYPE,
		content: `<system-reminder>\n${body}\n</system-reminder>`,
		display: false,
		details: {
			kind: added.length > 0 ? "opening" : "update",
			files: Object.fromEntries([...added, ...changed].map((file) => [file.path, file.hash])),
			removed,
		},
		timestamp: Date.now(),
	};
}

/** The files the model has no copy of: every file in a new or compacted context, afterwards only files not sent yet. */
export function undeliveredContextFiles(files: ContextFile[], messages: AgentMessage[]): ContextFile[] {
	const delivered = readDelivered(messages);
	return delivered ? files.filter((file) => !delivered.has(file.path)) : files;
}

/**
 * The hash of each file the model has, by path, folded over the context-files messages still in context. Undefined
 * when none of them opens with the preamble, which is the case for a new session and after a compaction.
 */
function readDelivered(messages: AgentMessage[]): Map<string, string> | undefined {
	let delivered: Map<string, string> | undefined;
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== CONTEXT_FILES_MESSAGE_TYPE) continue;
		// Details are read back from the session file, so their shape is checked here.
		if (!Value.Check(deliverySchema, message.details)) continue;
		const { kind, files, removed } = message.details;
		if (kind === "opening") delivered ??= new Map();
		// An `update` whose opening message was compacted away does not count: the model lacks the preamble and the rest.
		if (!delivered) continue;
		for (const [path, hash] of Object.entries(files)) delivered.set(path, hash);
		for (const path of removed) delivered.delete(path);
	}
	return delivered;
}

function listFiles(files: ContextFile[], agentDir: string): string {
	return files
		.map((file) => `Contents of ${file.path}${describeFile(file, agentDir)}:\n\n${file.content.trim()}`)
		.join("\n\n");
}

/** The file in the agent directory applies to every project; the others come from the working directory and above. */
function describeFile(file: ContextFile, agentDir: string): string {
	return pathsEqual(dirname(file.path), agentDir)
		? " (user's private global instructions for all projects)"
		: " (project instructions, checked into the codebase)";
}
