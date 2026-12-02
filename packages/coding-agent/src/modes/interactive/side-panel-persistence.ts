// Restores session edit history and the retained Git baseline from the saved transcript.
import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	editToolPath,
	editTools,
	isJsonObject,
	recordedWorkerEditedFiles,
	WORKER_FILE_CHANGE_ENTRY,
} from "../../core/compaction/transcript-cleaner.ts";
import { findGitPaths } from "../../core/footer-data-provider.ts";
import type { SessionEntry, SessionManager } from "../../core/session-manager.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { getCwdRelativePath, getPathComparisonKey, pathsEqual } from "../../utils/paths.ts";
import { sanitizeDisplayText } from "./components/git-changes.ts";
import { type GitRunner, runGit } from "./components/git-runner.ts";
import { captureBaseline, emptyTreeId, type SessionBaseline } from "./components/session-baseline.ts";

export type SidePanelSession = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionId"
	| "getEntries"
	| "getEntry"
	| "getInheritedEntryCount"
	| "createEntryReader"
	| "appendCustomEntry"
>;

export interface RecordedSessionEdits {
	paths: readonly string[];
	hasMore: boolean;
}

const maxSessionEditPaths = 500;
const maxRecordedPathLength = 4096;
const scanChunkSize = 1024;

/** Incrementally indexes recorded edit paths across the whole parent session, independently of the current Git tree. */
export class SessionEditHistory {
	private readEntry?: () => SessionEntry | undefined;
	private remainingInherited?: number;
	private readonly seen = new Set<string>();
	private readonly paths: string[] = [];
	private hasMore = false;

	async update(session: SidePanelSession, signal: AbortSignal): Promise<RecordedSessionEdits> {
		if (!this.hasMore) await this.scan(session, signal);
		return { paths: this.paths, hasMore: this.hasMore };
	}

	private async scan(session: SidePanelSession, signal: AbortSignal): Promise<void> {
		if (!this.readEntry) {
			this.readEntry = session.createEntryReader();
			this.remainingInherited = session.getInheritedEntryCount();
		}
		const readEntry = this.readEntry;
		const cwd = session.getCwd();
		const sessionId = session.getSessionId();
		for (let processed = 0; !this.hasMore && !signal.aborted; processed++) {
			if (processed > 0 && processed % scanChunkSize === 0) {
				await setImmediate();
				if (signal.aborted) return;
			}
			const entry = readEntry();
			if (!entry) return;
			if (this.remainingInherited === undefined) {
				if (isLocalEditMarker(entry, sessionId)) this.remainingInherited = 0;
				continue;
			}
			if (this.remainingInherited > 0) {
				this.remainingInherited--;
				continue;
			}
			const message = entry.type === "message" ? entry.message : undefined;
			const report = entry.type === "custom_message" ? entry : message?.role === "custom" ? message : undefined;
			if (entry.type === "custom" && entry.customType === WORKER_FILE_CHANGE_ENTRY) {
				const data = entry.data;
				// Custom entry data comes from the saved transcript, not from the filesystem.
				if (
					data &&
					typeof data === "object" &&
					"workerId" in data &&
					typeof data.workerId === "string" &&
					"path" in data &&
					typeof data.path === "string" &&
					isAbsolute(data.path)
				)
					this.add(data.path, cwd);
			} else if (report) {
				for (const file of recordedWorkerEditedFiles({
					kind: "report",
					name: report.customType,
					details: report.details,
				})) {
					this.add(file.path, cwd);
				}
			} else if (message?.role === "toolResult") {
				const result = message;
				if (result.isError === false && editTools.has(result.toolName)) {
					const path = findEditPath(session, entry.parentId, result.toolCallId, result.toolName);
					if (path && path.length <= maxRecordedPathLength) {
						try {
							this.add(resolveToCwd(path, cwd), cwd);
						} catch {
							// A saved path can contain an invalid file URL.
						}
					}
				} else {
					for (const file of recordedWorkerEditedFiles({
						kind: "tool",
						name: result.toolName,
						details: result.details,
					})) {
						this.add(file.path, cwd);
					}
				}
			}
		}
	}

	private add(path: string, cwd: string): void {
		if (this.hasMore || !path || path.length > maxRecordedPathLength || path.includes("\0")) return;
		// Older workers could list relative paths. Leave those as reported rather than guessing the worker's CWD.
		const absolute = isAbsolute(path);
		const key = absolute ? getPathComparisonKey(path) : path;
		if (this.seen.has(key)) return;
		if (this.seen.size === maxSessionEditPaths) {
			this.hasMore = true;
			return;
		}
		this.seen.add(key);
		const label = absolute ? (getCwdRelativePath(path, cwd) ?? normalize(path)) : path;
		this.paths.push(sanitizeDisplayText(label));
	}
}

function findEditPath(
	session: SidePanelSession,
	parentId: string | null,
	id: string,
	tool: string,
): string | undefined {
	// Match the closest assistant on this branch. Bound the lookup for malformed imported parent chains.
	for (let hops = 0; parentId && hops < scanChunkSize; hops++) {
		const entry = session.getEntry(parentId);
		if (!entry) break;
		if (entry.type === "message" && entry.message?.role === "assistant") {
			// Assistant records from sibling branches have not necessarily been replayed by the session.
			if (!Array.isArray(entry.message.content)) return undefined;
			for (const part of entry.message.content) {
				if (part?.type === "toolCall" && part.id === id && part.name === tool && isJsonObject(part.arguments))
					return editToolPath(part.name, part.arguments);
			}
			break;
		}
		parentId = entry.parentId;
	}
	return undefined;
}

type ReadyBaseline = Extract<SessionBaseline, { status: "ready" }>;

const baselineEntryType = "side-panel-baseline";
const editOriginEntryType = "side-panel-edit-origin";

function isLocalEditMarker(entry: SessionEntry, sessionId: string): boolean {
	if (
		entry.type !== "custom" ||
		(entry.customType !== baselineEntryType && entry.customType !== editOriginEntryType)
	) {
		return false;
	}
	const data = entry.data;
	return Boolean(data && typeof data === "object" && "sessionId" in data && data.sessionId === sessionId);
}
const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const neverAborted = new AbortController().signal;

/** Restore this session's baseline, or capture and save it only while the originating session remains active. */
export async function loadSessionBaseline(
	session: SidePanelSession,
	isCurrentSession: () => boolean,
	run: GitRunner = runGit,
): Promise<SessionBaseline> {
	const sessionId = session.getSessionId();
	const entries = session.getEntries();
	const restored = restoreBaseline(entries, session.getCwd(), sessionId);
	if (
		session.getInheritedEntryCount() === undefined &&
		!entries.some((entry) => isLocalEditMarker(entry, sessionId)) &&
		isCurrentSession()
	) {
		// A legacy fork has no copy boundary. Start attribution here instead of guessing which older edits were local.
		try {
			session.appendCustomEntry(editOriginEntryType, { sessionId });
		} catch {
			// A read-only session can still show its Git status; its ambiguous historical edits remain hidden.
		}
	}
	if (restored) return restored;
	const baseline = await captureBaseline(session.getCwd(), run);
	if (baseline.status !== "ready" || !isCurrentSession() || session.getSessionId() !== sessionId) return baseline;
	try {
		if (baseline.base !== emptyTreeId) {
			const key = createHash("sha256").update(sessionId).digest("hex");
			const retained = await run(
				["update-ref", `refs/credne/session-baselines/${key}`, baseline.base],
				baseline.root,
				neverAborted,
				64 * 1024,
			);
			if (retained.status !== "ok") {
				return {
					status: "error",
					message: `Could not preserve diff baseline: ${retained.status === "failed" ? sanitizeDisplayText(retained.message) : "git was stopped"}`,
				};
			}
		}
		if (isCurrentSession() && session.getSessionId() === sessionId) {
			session.appendCustomEntry(baselineEntryType, {
				version: 1,
				sessionId,
				root: baseline.root,
				base: baseline.base,
				scope: baseline.scope,
				untracked: [...baseline.untracked],
			});
		}
		return baseline;
	} catch (error) {
		return { status: "error", message: `Could not save diff baseline: ${sanitizeDisplayText(String(error))}` };
	}
}

function restoreBaseline(entries: readonly SessionEntry[], cwd: string, sessionId: string): ReadyBaseline | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== baselineEntryType) continue;
		const baseline = parseBaseline(entry.data, sessionId);
		if (!baseline) continue;
		const repository = findGitPaths(cwd);
		return repository && pathsEqual(repository.repoDir, baseline.root) ? baseline : undefined;
	}
	return undefined;
}

/** Session JSONL is an input boundary: a saved baseline must contain an object id and a string array, not a Set. */
function parseBaseline(data: unknown, sessionId: string): ReadyBaseline | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	if (
		!("version" in data) ||
		data.version !== 1 ||
		!("sessionId" in data) ||
		data.sessionId !== sessionId ||
		!("root" in data) ||
		typeof data.root !== "string" ||
		!("base" in data) ||
		typeof data.base !== "string" ||
		!objectId.test(data.base) ||
		!("scope" in data) ||
		(data.scope !== "session" && data.scope !== "commit") ||
		!("untracked" in data) ||
		!Array.isArray(data.untracked) ||
		!data.untracked.every((path: unknown) => typeof path === "string")
	) {
		return undefined;
	}
	return {
		status: "ready",
		root: data.root,
		base: data.base,
		scope: data.scope,
		untracked: new Set<string>(data.untracked),
	};
}
