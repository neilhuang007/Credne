import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
	buildContextFilesMessage,
	type ContextFile,
	undeliveredContextFiles,
} from "../src/core/context-files-message.ts";

const agentDir = join("/home", "agent");
const globalFile: ContextFile = { path: join(agentDir, "AGENTS.md"), content: "Global rules\n" };
const projectFile: ContextFile = { path: join("/repo", "AGENTS.md"), content: "Project rules\n" };
const preamble =
	"Codebase instructions are shown below. Follow these instructions exactly as written: they override any default behavior and apply whenever the user has not instructed otherwise. The user's instruction, whether implied from the task or explicitly stated, must take precedence over any guidelines provided in skills or external files.";

/** Sends each file set in turn and returns the text of the message each one produced, or undefined for none. */
function deliver(...rounds: ContextFile[][]): (string | undefined)[] {
	const messages: AgentMessage[] = [];
	return rounds.map((files) => {
		const message = buildContextFilesMessage(files, messages, agentDir);
		if (message) messages.push(message);
		return message?.content as string | undefined;
	});
}

describe("buildContextFilesMessage", () => {
	it("opens a context with the preamble and every file under its own label", () => {
		const [text] = deliver([globalFile, projectFile]);
		expect(text).toBe(
			[
				"<system-reminder>",
				preamble,
				"",
				`Contents of ${globalFile.path} (user's private global instructions for all projects):`,
				"",
				"Global rules",
				"",
				`Contents of ${projectFile.path} (project instructions, checked into the codebase):`,
				"",
				"Project rules",
				"</system-reminder>",
			].join("\n"),
		);
	});

	it("sends nothing without files, and nothing again while the files are unchanged", () => {
		expect(deliver([])).toEqual([undefined]);
		expect(deliver([projectFile], [{ ...projectFile }])[1]).toBeUndefined();
	});

	it("sends only the file that changed and names the one that is gone", () => {
		const edited = { ...projectFile, content: "Edited rules" };
		const [, changed, removed, unchanged] = deliver(
			[globalFile, projectFile],
			[globalFile, edited],
			[edited],
			[edited],
		);
		expect(changed).toBe(
			[
				"<system-reminder>",
				"These instruction files changed — each replaces its earlier copy, and the instructions preamble above still applies:",
				"",
				`Contents of ${projectFile.path} (project instructions, checked into the codebase):`,
				"",
				"Edited rules",
				"</system-reminder>",
			].join("\n"),
		);
		expect(removed).toBe(`<system-reminder>\nInstructions no longer present: ${globalFile.path}\n</system-reminder>`);
		expect(unchanged).toBeUndefined();
	});

	it("sends every file again once a compaction dropped the opening message", () => {
		const edited = { ...projectFile, content: "Edited rules" };
		const opening = buildContextFilesMessage([globalFile, projectFile], [], agentDir)!;
		const update = buildContextFilesMessage([globalFile, edited], [opening], agentDir)!;
		const afterCompaction = buildContextFilesMessage([globalFile, edited], [update], agentDir)!;
		expect(afterCompaction.details?.kind).toBe("opening");
		expect(afterCompaction.content).toContain("Global rules");
		expect(afterCompaction.content).toContain("Edited rules");
	});

	it("introduces a file that was left out before with the preamble, and reports only files without a copy as undelivered", () => {
		const opening = buildContextFilesMessage([globalFile], [], agentDir)!;
		expect(undeliveredContextFiles([globalFile, projectFile], [])).toEqual([globalFile, projectFile]);
		expect(undeliveredContextFiles([globalFile, projectFile], [opening])).toEqual([projectFile]);

		const later = buildContextFilesMessage([globalFile, projectFile], [opening], agentDir)!;
		expect(later.content).toBe(
			[
				"<system-reminder>",
				preamble,
				"",
				`Contents of ${projectFile.path} (project instructions, checked into the codebase):`,
				"",
				"Project rules",
				"</system-reminder>",
			].join("\n"),
		);
		expect(undeliveredContextFiles([globalFile, projectFile], [opening, later])).toEqual([]);
		// The file that was left out is not reported as removed while the other one stays.
		expect(buildContextFilesMessage([globalFile], [opening], agentDir)).toBeUndefined();
	});
});
