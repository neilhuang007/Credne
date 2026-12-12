// Check the boundaries of one standard Zstandard frame, leaving decoding to Node.

/** Reject truncated frames and, by default, trailing bytes. `push` returns the number of frame bytes consumed. */
export function createZstdFrameValidator(options?: { trailing: "ignore" }): {
	push(chunk: Buffer): number;
	finish(): void;
} {
	// Only frame and block descriptors need buffering (RFC 8878).
	const descriptor = Buffer.allocUnsafe(5);
	let stage: "frame" | "frameFields" | "blockHeader" | "block" | "checksum" | "done" = "frame";
	let remaining = 5;
	let hasChecksum = false;
	let lastBlock = false;
	return {
		push(chunk) {
			let offset = 0;
			while (offset < chunk.length || (remaining === 0 && stage !== "done")) {
				if (stage === "done") {
					if (options?.trailing === "ignore") return offset;
					throw new Error("Expected exactly one Zstandard frame");
				}
				const size = Math.min(remaining, chunk.length - offset);
				if (stage === "frame" || stage === "blockHeader") {
					chunk.copy(descriptor, (stage === "frame" ? 5 : 3) - remaining, offset, offset + size);
				}
				remaining -= size;
				offset += size;
				if (remaining !== 0) continue;

				switch (stage) {
					case "frame": {
						if (descriptor.readUInt32LE() !== 0xfd2fb528) throw new Error("Not a Zstandard frame");
						const flags = descriptor[4];
						const singleSegment = (flags & 0x20) !== 0;
						const sizeFlag = flags >>> 6;
						if ((flags & 3) !== 0) throw new Error("Zstandard dictionaries are not supported");
						hasChecksum = (flags & 4) !== 0;
						remaining = Number(!singleSegment) + (sizeFlag === 0 ? Number(singleSegment) : 1 << sizeFlag);
						stage = "frameFields";
						break;
					}
					case "frameFields":
						stage = "blockHeader";
						remaining = 3;
						break;
					case "blockHeader": {
						const block = descriptor.readUIntLE(0, 3);
						const type = (block >>> 1) & 3;
						if (type === 3) throw new Error("Invalid Zstandard block type");
						lastBlock = (block & 1) !== 0;
						remaining = type === 1 ? 1 : block >>> 3;
						stage = "block";
						break;
					}
					case "block":
						stage = !lastBlock ? "blockHeader" : hasChecksum ? "checksum" : "done";
						remaining = !lastBlock ? 3 : hasChecksum ? 4 : 0;
						break;
					case "checksum":
						stage = "done";
						break;
				}
			}
			return offset;
		},
		finish() {
			if (stage !== "done") throw new Error("Truncated Zstandard frame");
		},
	};
}
