// Build paired file context profiles and verify their source against the indexed snapshot.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { clip, readBlobs } from "./index.mjs";

const maxFiles = 8;
const maxStateBytes = 12 * 1024;
const maxBlobBytes = 512 * 1024;
const lineBytes = 128;

/** Return all four profiles only after verifying the prepared evidence locally. */
export function fileContextProfiles(index, { revision, entries, state }) {
	assert(typeof state.query === "string" && Object.keys(state).length === 2, "Invalid prepared state");
	const ids = Object.keys(state.files);
	assert(
		ids.length <= maxFiles && ids.length === entries.length && entries.every(({ id }, i) => id === ids[i]),
		"Invalid prepared file count or order",
	);
	assert(stateBytes(state) <= maxStateBytes, "Standard state exceeds 12 KiB");
	const files = indexedFiles(index, revision, entries);
	const drafts = entries.map(({ id, path, anchor }, i) => {
		const map = state.files[id];
		assert(map.path === path, "Prepared path does not match its file map");
		const lines = files[i];
		const seen = verifyFileMap(map, anchor, lines);
		const lean = leanMap(map, anchor.line);
		const excerpts = map.excerpts ?? [];
		const candidates = neighboringRows(excerpts, lines, seen);
		const wider = candidates.length ? { ...map, excerpts: [...excerpts] } : map;
		return { id, path, lean, wider, candidates, lineCount: lines.length, sent: seen.size };
	});
	const makeState = (map) => ({
		query: state.query,
		files: Object.fromEntries(drafts.map((draft) => [draft.id, map(draft)])),
	});
	const paths = makeState(({ path }) => ({ path }));
	const lean = makeState((draft) => draft.lean);
	const wider = makeState((draft) => draft.wider);
	widen(wider, drafts);
	assert(
		[paths, lean, wider].every((arm) => stateBytes(arm) <= maxStateBytes),
		"Profile state exceeds 12 KiB",
	);
	return [
		{ name: "paths", state: paths },
		{ name: "lean", state: lean },
		{ name: "standard", state },
		{ name: "wider", state: wider },
	];
}

function stateBytes(state) {
	return Buffer.byteLength(JSON.stringify(state));
}

function indexedFiles(index, revision, entries) {
	const db = new DatabaseSync(index, { readOnly: true });
	let snapshot;
	let files;
	try {
		snapshot = db.prepare("SELECT repo, revision FROM snapshot").get();
		assert(snapshot && snapshot.revision === revision, "Prepared revision does not match the indexed snapshot");
		const lookup = db.prepare("SELECT oid, bytes FROM files WHERE path = ?");
		assert(new Set(entries.map(({ path }) => path)).size === entries.length, "Repeated prepared path");
		files = entries.map(({ path }) => {
			const file = lookup.get(path);
			assert(
				file &&
					/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(file.oid) &&
					Number.isSafeInteger(file.bytes) &&
					file.bytes >= 0 &&
					file.bytes <= maxBlobBytes,
				"Missing or invalid indexed blob",
			);
			return file;
		});
	} finally {
		db.close();
	}
	if (!files.length) return [];
	return readBlobs(snapshot.repo, files).map((blob, i) => {
		assert(blob.length === files[i].bytes, "Indexed blob length mismatch");
		const lines = blob.toString("utf8").split(/\r?\n/);
		if (lines.at(-1) === "") lines.pop();
		return lines;
	});
}

function verifyFileMap(map, { start, end, line, preview }, lines) {
	assert(
		[start, end, line].every(Number.isSafeInteger) &&
			1 <= start &&
			start <= line &&
			line <= end &&
			end <= lines.length,
		"Invalid primary anchor range",
	);
	const anchorText = lines[line - 1].trim();
	assert(anchorText, "Primary anchor is blank");
	if (preview !== undefined) {
		assert(preview === clip(anchorText, lineBytes), "Invalid primary anchor preview");
	}
	assert(
		Object.keys(map).every((key) => ["path", "declarations", "excerpts"].includes(key)),
		"Invalid file map key",
	);
	const seen = new Set();
	for (const rows of [map.declarations, map.excerpts]) {
		if (rows === undefined) continue;
		assert(Array.isArray(rows), "Invalid file map evidence");
		for (const { line, text, ...extra } of rows) {
			assert(!Object.keys(extra).length, "Invalid evidence row key");
			assert(
				Number.isSafeInteger(line) && line >= 1 && line <= lines.length && !seen.has(line),
				"Invalid evidence coordinate",
			);
			assert(text && text === clip(lines[line - 1].trim(), lineBytes), "Evidence does not match indexed source");
			seen.add(line);
		}
	}
	assert(seen.size < lines.length, "File map includes every source line");
	return seen;
}

function leanMap({ path, declarations, excerpts }, primary) {
	// The ranker already orders declarations by relevance, including its aliases.
	const declaration = declarations?.find(({ line }) => line === primary) ?? declarations?.[0];
	const excerpt = excerpts?.find(({ line }) => line === primary);
	return { path, ...(declaration && { declarations: [declaration] }), ...(excerpt && { excerpts: [excerpt] }) };
}

function neighboringRows(excerpts, lines, seen) {
	const excerptLines = new Set(excerpts.map(({ line }) => line));
	const edges = [];
	for (const { line } of excerpts) {
		if (!excerptLines.has(line - 1)) edges.push([line, -1]);
		if (!excerptLines.has(line + 1)) edges.push([line, 1]);
	}
	const occupied = new Set(seen);
	const rows = [];
	for (const distance of [1, 2]) {
		for (const [edge, side] of edges) {
			const line = edge + side * distance;
			if (line < 1 || line > lines.length || occupied.has(line)) continue;
			const text = lines[line - 1].trim();
			if (!text) continue;
			rows.push({ line, text: clip(text, lineBytes) });
			occupied.add(line);
		}
	}
	return rows;
}

function widen(state, drafts) {
	// Give each file one opportunity per round so earlier files do not consume the whole budget.
	const rounds = Math.max(0, ...drafts.map(({ candidates }) => candidates.length));
	for (let round = 0; round < rounds; round++) {
		for (const draft of drafts) {
			const row = draft.candidates[round];
			if (!row || draft.sent >= draft.lineCount - 1) continue;
			draft.wider.excerpts.push(row);
			if (stateBytes(state) <= maxStateBytes) draft.sent++;
			else draft.wider.excerpts.pop();
		}
	}
	for (const { wider, candidates } of drafts) {
		if (candidates.length) wider.excerpts.sort((a, b) => a.line - b.line);
	}
}
