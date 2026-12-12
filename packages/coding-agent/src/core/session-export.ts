import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { link, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { constants, createZstdCompress, zstdDecompress } from "node:zlib";
import { resolvePath } from "../utils/paths.ts";
import { createZstdFrameValidator } from "../utils/zstd-frame.ts";
import { archiveNestedDecodedBytes, createSessionArchiveBudget, isArchiveSessionPath } from "./session-archive.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader, type SessionManager } from "./session-manager.ts";

type TrailingEntries = (parentId: string | null, timestamp: string) => readonly object[];

/** Serialize the current branch and optional export-only entries as JSONL. */
export function serializeSessionBranch(
	sessionManager: SessionManager,
	createTrailingEntries?: TrailingEntries,
): string {
	return Array.from(
		sessionBranchEntries(sessionManager, createTrailingEntries),
		(entry) => `${JSON.stringify(entry)}\n`,
	).join("");
}

/** Stream the same branch JSONL as a checksummed Zstandard frame. */
export async function exportSessionToZstdJsonl(sessionManager: SessionManager, outputPath: string): Promise<string> {
	const filePath = resolvePath(outputPath);
	const dir = dirname(filePath);
	await mkdir(dir, { recursive: true });
	if (isArchiveSessionPath(filePath, sessionManager.getSessionFile())) {
		throw new Error("Cannot export over the current session file");
	}
	const tempPath = join(dir, `.session-export-${randomUUID()}.tmp`);
	const file = await open(tempPath, "wx", 0o600);
	try {
		await pipeline(
			(function* () {
				const budget = createSessionArchiveBudget(" Use a plain .jsonl export for larger branches.");
				for (const entry of sessionBranchEntries(sessionManager)) {
					const line = `${JSON.stringify(entry)}\n`;
					budget.add(Buffer.byteLength(line) + archiveNestedDecodedBytes(entry));
					yield line;
				}
			})(),
			createZstdCompress({ params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
			keepSingleZstdFrame,
			file.createWriteStream(),
		);
		// Publishing by link is atomic and won't overwrite an existing file, even if one appeared during export.
		await link(tempPath, filePath);
		return filePath;
	} finally {
		try {
			await file.close();
		} finally {
			await rm(tempPath, { force: true });
		}
	}
}

const decompress = promisify(zstdDecompress);

async function* keepSingleZstdFrame(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
	const frame = createZstdFrameValidator({ trailing: "ignore" });
	const trailingChunks: Buffer[] = [];
	let trailingBytes = 0;
	for await (const chunk of chunks) {
		const count = frame.push(chunk);
		if (count > 0) yield chunk.subarray(0, count);
		if (count === chunk.length) continue;
		// Node can finish twice and append an empty frame. Never discard a frame with data.
		trailingBytes += chunk.length - count;
		if (trailingBytes > 64) throw new Error("Unexpected data after compressed session frame");
		trailingChunks.push(chunk.subarray(count));
	}
	frame.finish();
	const trailing = Buffer.concat(trailingChunks, trailingBytes);
	for (let offset = 0; offset < trailing.length; ) {
		const frame = createZstdFrameValidator({ trailing: "ignore" });
		const count = frame.push(trailing.subarray(offset));
		frame.finish();
		if ((await decompress(trailing.subarray(offset, offset + count), { maxOutputLength: 1 })).length !== 0) {
			throw new Error("Unexpected data after compressed session frame");
		}
		offset += count;
	}
}

function* sessionBranchEntries(
	sessionManager: SessionManager,
	createTrailingEntries?: TrailingEntries,
): Generator<object> {
	const timestamp = new Date().toISOString();
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: sessionManager.getSessionId(),
		timestamp,
		cwd: sessionManager.getCwd(),
	};
	const branch = sessionManager.getBranch();
	yield header;
	let parentId: string | null = null;
	for (const entry of branch) {
		yield { ...entry, parentId };
		parentId = entry.id;
	}
	yield* createTrailingEntries?.(parentId, timestamp) ?? [];
}

/** Write the current session branch and optional export-only entries as JSONL. */
export function exportSessionToJsonl(
	sessionManager: SessionManager,
	outputPath?: string,
	createTrailingEntries?: TrailingEntries,
): string {
	const filePath = resolvePath(
		outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
		process.cwd(),
	);
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(filePath, serializeSessionBranch(sessionManager, createTrailingEntries));
	return filePath;
}
