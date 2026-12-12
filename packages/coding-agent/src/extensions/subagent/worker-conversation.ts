// Stores inherited worker conversations as plain UTF-8 or one bounded zstd frame.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createZstdFrameValidator } from "../../utils/zstd-frame.ts";
import type { SubagentContextSnapshot } from "./context.ts";

const minConversationBytes = 32 * 1024;
const maxWindowLog = 24;
const maxConversationBytes = 1 << maxWindowLog;
const maxStoredFraction = 7 / 8;
const compressedConversations = new WeakMap<SubagentContextSnapshot, Buffer | null>();

/** Reuses the storage decision and compressed bytes when siblings share a snapshot. */
export function encodeWorkerConversation(
	context: Extract<SubagentContextSnapshot, { conversation: string }>,
): Buffer | null {
	let stored = compressedConversations.get(context);
	if (stored !== undefined) return stored;
	stored = null;
	const size = Buffer.byteLength(context.conversation, "utf8");
	if (size >= minConversationBytes && size <= maxConversationBytes) {
		const compressed = zstdCompressSync(context.conversation, {
			params: { [constants.ZSTD_c_compressionLevel]: 1, [constants.ZSTD_c_checksumFlag]: 1 },
		});
		if (compressed.length <= size * maxStoredFraction) stored = compressed;
	}
	compressedConversations.set(context, stored);
	return stored;
}

/** Reads either storage format without changing the UTF-8 text passed to the worker. */
export function readWorkerConversation(file: string): string {
	if (!file.endsWith(".zst")) return readFileSync(file, "utf8");
	// The private file is a disk boundary: bound the input, the decoder window and the decoded bytes.
	const fd = openSync(file, "r");
	try {
		const { size } = fstatSync(fd);
		if (size === 0 || size > maxConversationBytes * maxStoredFraction)
			throw new Error(`Invalid compressed worker conversation size: ${file}`);
		const stored = Buffer.allocUnsafe(size);
		for (let offset = 0; offset < size; ) {
			const read = readSync(fd, stored, offset, size - offset, null);
			if (read === 0) throw new Error(`Incomplete compressed worker conversation: ${file}`);
			offset += read;
		}
		// Native streaming decompression can return a prefix for a truncated frame.
		const frame = createZstdFrameValidator();
		frame.push(stored);
		frame.finish();
		return zstdDecompressSync(stored, {
			maxOutputLength: maxConversationBytes,
			params: { [constants.ZSTD_d_windowLogMax]: maxWindowLog },
		}).toString("utf8");
	} finally {
		closeSync(fd);
	}
}
