// Stage and validate a portable active-branch session archive before publishing it as JSONL.

import { randomUUID } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import { type FileHandle, mkdir, open, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { constants, createZstdDecompress } from "node:zlib";
import { canonicalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import { createZstdFrameValidator } from "../utils/zstd-frame.ts";
import { assertSessionCwdExists } from "./session-cwd.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "./session-manager.ts";

export const SESSION_ARCHIVE_SUFFIX = ".jsonl.zst";

const MAX_ARCHIVE_MIB = 256;
const MAX_ARCHIVE_BYTES = MAX_ARCHIVE_MIB * 1024 * 1024;

type ArchiveTarget = { kind: "resume"; cwdOverride?: string } | { kind: "fork"; cwd: string };

/** Expand and validate the archive privately, including the destination cwd, before returning its staging path. */
export async function stageSessionArchive(
	source: string,
	sessionDir: string,
	fallbackCwd: string,
	target: ArchiveTarget,
): Promise<{ path: string; stem: string; cwd: string; cleanup(): Promise<void> }> {
	if (!(await stat(source)).isFile()) throw new Error("Expected a regular session archive file");
	await mkdir(sessionDir, { recursive: true });
	const paths: string[] = [];
	const cleanup = async () => {
		await Promise.all(paths.map((path) => rm(path, { force: true })));
	};
	const stage = async <T>(write: (file: FileHandle) => Promise<T>) => {
		const path = join(sessionDir, `.session-import-${randomUUID()}.tmp`);
		const file = await open(path, "wx", 0o600);
		paths.push(path);
		try {
			return { path, result: await write(file) };
		} finally {
			await file.close();
		}
	};
	try {
		const { path, result } = await stage((file) => decompressSessionBranch(source, file));
		const cwd = resolvePath(target.kind === "fork" ? target.cwd : (target.cwdOverride ?? result.storedCwd));
		assertSessionCwdExists({ getSessionFile: () => source, getCwd: () => cwd }, fallbackCwd);
		if (target.kind === "resume") {
			const stem = basename(source).slice(0, -SESSION_ARCHIVE_SUFFIX.length) || "imported-session";
			return { path, stem, cwd, cleanup };
		}

		const id = randomUUID();
		const timestamp = new Date().toISOString();
		const forkHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp,
			cwd,
			parentSession: source,
			inheritedEntryCount: result.entryCount,
		};
		const fork = await stage((file) =>
			pipeline(
				(async function* () {
					yield `${JSON.stringify(forkHeader)}\n`;
					yield* createReadStream(path, { start: result.headerBytes });
				})(),
				file.createWriteStream(),
			),
		);
		return { path: fork.path, stem: `${timestamp.replace(/[:.]/g, "-")}_${id}`, cwd, cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}

/** Choose a name not occupied by an existing file or the current session's pending file. */
export function availableArchiveImportPath(dir: string, stem: string, current: string | undefined): string {
	let path = join(dir, `${stem}.jsonl`);
	let suffix = 1;
	while (lstatSync(path, { throwIfNoEntry: false }) || isArchiveSessionPath(path, current)) {
		path = join(dir, `${stem}-${suffix++}.jsonl`);
	}
	return path;
}

/** Compare output to a session path even when it has not been persisted yet. */
export function isArchiveSessionPath(path: string, current: string | undefined): boolean {
	return (
		current !== undefined &&
		pathsEqual(
			join(canonicalizePath(dirname(path)), basename(path)),
			join(canonicalizePath(dirname(current)), basename(current)),
		)
	);
}

/** Apply the same expanded-size budget to import and export. */
export function createSessionArchiveBudget(extraHint = ""): { add(bytes: number): void } {
	let total = 0;
	return {
		add(bytes) {
			total += bytes;
			if (total > MAX_ARCHIVE_BYTES) {
				throw new Error(`Session archive exceeds the ${MAX_ARCHIVE_MIB} MiB decompressed limit.${extraHint}`);
			}
		},
	};
}

/** Count known packed worker reports that the ordinary session reader could expand on open. */
export function archiveNestedDecodedBytes(entry: object): number {
	const owner = "message" in entry && isRecord(entry.message) ? entry.message : entry;
	if (!("packedWorkerReportDetails" in owner) || ("details" in owner && owner.details !== undefined)) return 0;
	const packed = owner.packedWorkerReportDetails;
	if (!isRecord(packed) || (packed.codec !== "zstd-base64-v1" && packed.codec !== "deflate-base64-v1")) return 0;
	const bytes = packed.bytes;
	return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 8192 && bytes <= 16 * 1024 * 1024
		? bytes
		: 0;
}

async function* checkZstdFrame(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
	const frame = createZstdFrameValidator();
	for await (const chunk of source) {
		frame.push(chunk);
		yield chunk;
	}
	frame.finish();
}

async function decompressSessionBranch(source: string, destination: FileHandle) {
	const budget = createSessionArchiveBudget();
	let storedCwd: string | undefined;
	let headerBytes = 0;
	const entryIds = new Set<string>();
	let parentId: string | null = null;
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	await pipeline(
		createReadStream(source),
		checkZstdFrame,
		createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 27 } }),
		async function* (chunks: AsyncIterable<Buffer>) {
			let parts: Buffer[] = [];
			for await (const chunk of chunks) {
				budget.add(chunk.length);
				let start = 0;
				for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
					const tail = chunk.subarray(start, nl);
					const line = parts.length === 0 ? tail : Buffer.concat([...parts, tail]);
					parts = [];
					start = nl + 1;
					const entry = parseArchiveLine(line, decoder, storedCwd === undefined ? 1 : entryIds.size + 2);
					budget.add(archiveNestedDecodedBytes(entry));
					if (storedCwd === undefined) {
						if (
							entry.type !== "session" ||
							entry.version !== CURRENT_SESSION_VERSION ||
							typeof entry.cwd !== "string" ||
							!entry.cwd ||
							entry.cwd.includes("\0")
						) {
							throw new Error(`Expected a version ${CURRENT_SESSION_VERSION} session header`);
						}
						storedCwd = entry.cwd;
						headerBytes = line.length + 1;
					} else {
						if (entryIds.has(entry.id) || entry.parentId !== parentId || !isArchiveBranchEntry(entry)) {
							throw new Error(`Invalid branch entry on line ${entryIds.size + 2}`);
						}
						entryIds.add(entry.id);
						parentId = entry.id;
					}
				}
				if (start < chunk.length) parts.push(chunk.subarray(start));
				yield chunk;
			}
			if (parts.length) throw new Error("Session archive ends with an incomplete JSONL line");
		},
		destination.createWriteStream(),
	);
	if (storedCwd === undefined) throw new Error("Session archive has no header");
	return { storedCwd, headerBytes, entryCount: entryIds.size };
}

function parseArchiveLine(line: Buffer, decoder: TextDecoder, number: number) {
	let entry: unknown;
	try {
		entry = JSON.parse(decoder.decode(line));
	} catch {
		// JSON.parse can quote private contents; report only the failing line.
		throw new Error(`Invalid session JSONL on line ${number}`);
	}
	if (!isArchiveRecord(entry)) throw new Error(`Invalid session record on line ${number}`);
	return entry;
}

function isArchiveRecord(entry: unknown): entry is Record<string, unknown> & { id: string } {
	return (
		isRecord(entry) &&
		typeof entry.id === "string" &&
		entry.id !== "" &&
		typeof entry.timestamp === "string" &&
		Number.isFinite(Date.parse(entry.timestamp))
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Check the envelope and payloads consumed immediately on open. Extension data remains opaque.
function isArchiveBranchEntry(entry: Record<string, unknown>): boolean {
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (!isRecord(message) || typeof message.role !== "string" || !message.role) return false;
			if (message.role === "assistant") {
				return Array.isArray(message.content) && isRecord(message.usage) && isRecord(message.usage.cost);
			}
			if (message.role === "user" || message.role === "toolResult" || message.role === "custom") {
				return typeof message.content === "string" || Array.isArray(message.content);
			}
			return true;
		}
		case "context_edit":
			return typeof entry.targetId === "string" && (entry.replacement === null || isRecord(entry.replacement));
		case "usage":
			return isRecord(entry.usage) && isRecord(entry.usage.cost);
		case "compaction":
		case "branch_summary":
			return (
				typeof entry.summary === "string" &&
				(entry.usage === undefined || (isRecord(entry.usage) && isRecord(entry.usage.cost)))
			);
		case "custom_message":
			return (
				typeof entry.customType === "string" && (typeof entry.content === "string" || Array.isArray(entry.content))
			);
		case "custom":
			return typeof entry.customType === "string";
		case "label":
		case "session_info":
		case "model_change":
		case "thinking_level_change":
			return true;
		default:
			return false;
	}
}
