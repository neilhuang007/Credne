// Rank grep matches locally with BM25F and format selected lines in grep order within each file.
import { tokenize } from "../../extensions/tool-search/tool.ts";
import type { GreppiSource, SourceLine } from "./greppi-command.ts";
import { sliceHead } from "./truncate.ts";

const maxFiles = 12;
const maxMatches = 3060;
const maxMatchChars = 192_000;
const maxEvidenceLines = 12;
const maxLines = 50;
const maxBytes = 8 * 1024;

export interface GreppiShortlist {
	lines: SourceLine[];
	partial: boolean;
}

export interface ScoredLine {
	line: SourceLine;
	probability: number;
}

/** Rank paths and matching source separately, then share the shortlist across files. */
export function shortlist(source: GreppiSource, task: string, title: string): GreppiShortlist {
	// Explicit file operands already constrain grep. Including their names in the query
	// would reward rare, unrelated names over a pattern found in every candidate.
	const patterns = sliceHead(source.patterns, 2048);
	const query = `${title}\n${patterns}`;
	const terms = new Set(tokenize(query));
	const symbols = new Set((title || patterns).match(/[\p{L}_$][\p{L}\p{N}_$]*/gu));
	const queryTerms = task === title ? terms : new Set(tokenize(`${task}\n${patterns}`));
	const files = [...Map.groupBy(source.lines, (line) => line.path)].map(([path, lines]) => {
		const unique = new Map<number, SourceLine>();
		for (const line of lines) unique.set(line.number, line);
		return indexFile(path, [...unique.values()], terms, symbols, queryTerms);
	});
	const focus = [title, patterns, ...source.paths].join("\n");
	const wantDocs = /\b(docs?|documentation|readme|tutorial|examples?|manual|markdown|rst|md)\b/i.test(focus);
	const wantTests = /\b(tests?|testing|specs?|fixtures?)\b/i.test(focus);
	scoreFiles(files);
	for (const file of files) {
		if (!wantDocs && /(?:^|\/)(?:docs?|examples?)\/|\.(?:mdx?|rst|txt)$/i.test(file.path)) file.score *= 0.15;
		if (
			!wantTests &&
			/(?:^|\/)(?:tests?|testing|specs?|fixtures?)\/|(?:^|\/)test_|[._](?:test|spec)\./i.test(file.path)
		)
			file.score *= 0.4;
	}
	files.sort((a, b) => b.score - a.score);
	const groups = files
		.slice(0, maxFiles)
		.map(({ hits }) => hits.sort((a, b) => b.exact - a.exact || b.weight - a.weight || b.field - a.field));
	const lines: SourceLine[] = [];
	let chars = 0;
	for (let rank = 0; groups.some((group) => rank < group.length); rank++) {
		for (const group of groups) {
			const hit = group[rank];
			if (!hit) continue;
			const { line } = hit;
			chars += line.text.length + line.path.length;
			if (lines.length === maxMatches || chars > maxMatchChars) return { lines, partial: true };
			lines.push(line);
		}
	}
	return { lines, partial: files.length > maxFiles };
}

// Path, declaration, ordinary source and import. These are ranking hints only, so an
// unfamiliar language still contributes every hit through the ordinary source field.
const pathField = 0;
const declarationField = 1;
const bodyField = 2;
const importField = 3;
const weights = [3, 4, 1, 0.25];
const declaration =
	/^\s*(?:(?:export|default|declare|public|private|protected|static|async|abstract|pub)\s+)*(?:class|interface|type|enum|function|def|fn|func|struct|trait|const|let|var|module)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u;
const importLine = /^\s*(?:import\b|from\s+\S+\s+import\b|use\s+|#include\b|(?:const|let|var)\s+.*?=\s*require\s*\()/;

function indexFile(
	path: string,
	lines: SourceLine[],
	terms: Set<string>,
	symbols: Set<string>,
	queryTerms: Set<string>,
) {
	const lengths = weights.map(() => 0);
	const frequencies = new Map<string, number[]>();
	function add(field: number, words: string[]) {
		lengths[field] += words.length;
		for (const word of words) {
			if (!terms.has(word)) continue;
			let counts = frequencies.get(word);
			if (!counts) {
				counts = weights.map(() => 0);
				frequencies.set(word, counts);
			}
			// Repeated imports establish the same dependency only once.
			if (field === importField) counts[field] = 1;
			else counts[field]++;
		}
	}
	const pathTerms = tokenize(path);
	add(pathField, pathTerms);
	const fileTerms = new Set(pathTerms.filter((term) => terms.has(term)));
	const hits = lines.map((line) => {
		const imported = importLine.test(line.text);
		const name = imported ? undefined : declaration.exec(line.text)?.[1];
		const field = imported ? importField : name ? declarationField : bodyField;
		const words = tokenize(line.text);
		add(field, words);
		let weight = 0;
		for (const term of new Set(words)) if (queryTerms.has(term)) weight++;
		// Prefer a declaration that names the requested concept in the file that owns it.
		const exact =
			name && symbols.has(name)
				? 2
				: name && fileTerms.size && tokenize(name).some((term) => fileTerms.has(term))
					? 1
					: 0;
		return { line, weight, field: weights[field], exact };
	});
	return { path, hits, frequencies, lengths, score: 1 };
}

// BM25F normalizes each field by its average length and combines the weighted
// frequencies before applying saturation. A term counts once per file for IDF.
function scoreFiles(files: ReturnType<typeof indexFile>[]) {
	const totals = weights.map(() => 0);
	const documents = new Map<string, number>();
	for (const { lengths, frequencies } of files) {
		for (const [field, length] of lengths.entries()) totals[field] += length;
		for (const word of frequencies.keys()) documents.set(word, (documents.get(word) ?? 0) + 1);
	}
	const k1 = 1.2;
	for (const file of files) {
		const boosts = weights.map((weight, field) => {
			const b = field === pathField ? 0.25 : 0.75;
			const average = totals[field] / files.length || 1;
			return weight / (1 - b + (b * file.lengths[field]) / average);
		});
		for (const [word, counts] of file.frequencies) {
			const frequency = counts.reduce((sum, count, field) => sum + count * boosts[field], 0);
			const df = documents.get(word) ?? 0;
			const idf = Math.log(1 + (files.length - df + 0.5) / (df + 0.5));
			file.score += (idf * (k1 + 1) * frequency) / (k1 + frequency);
		}
		// One saturated rare term for a named declaration, half for a shared path and name token.
		const strongest = file.hits.reduce((best, hit) => Math.max(best, hit.exact), 0);
		file.score += (strongest / 2) * Math.log(1 + files.length) * (k1 + 1);
	}
}

/** Reserve the strongest line of each relevant file before filling the remaining evidence budget. */
export function rankedEvidence(evidence: ScoredLine[]): GreppiShortlist {
	evidence.sort((a, b) => b.probability - a.probability);
	const best = new Map<string, SourceLine>();
	for (const { line } of evidence) if (!best.has(line.path)) best.set(line.path, line);
	const selected = new Set(best.values());
	for (const { line } of evidence) {
		if (selected.size >= maxEvidenceLines) break;
		selected.add(line);
	}
	return { lines: [...selected], partial: evidence.length > selected.size };
}

/** Put high scoring lines back in source order, leaving explicit gaps between disjoint excerpts. */
export function renderExcerpts(
	lines: SourceLine[],
	partial: boolean,
	notice: string,
	path?: string,
	diagnostic = "",
): string {
	const reserve = Math.max(256, Buffer.byteLength(notice) + Buffer.byteLength(path ?? "") + 64);
	const output = diagnostic ? [diagnostic.trimEnd()] : [];
	let count = 0;
	const hasContext = lines.some((line) => !line.match);
	for (const file of fitExcerpts(lines, reserve + Buffer.byteLength(diagnostic))) {
		if (hasContext && count) output.push("--");
		for (const [index, line] of file.entries()) {
			if (index && file[index - 1].number + 1 < line.number) output.push("--");
			const separator = line.match ? ":" : "-";
			output.push(line.path ? [line.path, line.number, line.text].join(separator) : line.text);
			count++;
		}
	}
	if (!count) output.push("Grep matched. No source lines selected.");
	const status = [notice, (partial || count < lines.length) && "partial results", path && `full grep output: ${path}`];
	if (status.some(Boolean)) output.push(`[Greppi: ${status.filter(Boolean).join(", ")}]`);
	return output.join("\n");
}

/**
 * The lines a response can show, in selection order until 50 lines or 8 KiB less `reserved` bytes, then grouped by
 * file with each file's lines in source order and without repeats.
 */
export function fitExcerpts(lines: SourceLine[], reserved: number): SourceLine[][] {
	const byFile = new Map<string, SourceLine[]>();
	let bytes = reserved;
	for (const line of lines.slice(0, maxLines)) {
		bytes += Buffer.byteLength(line.path) + Buffer.byteLength(line.text) + 20;
		if (bytes > maxBytes) break;
		const file = byFile.get(line.path) ?? [];
		file.push(line);
		byFile.set(line.path, file);
	}
	return [...byFile.values()].map((file) =>
		file
			.sort((a, b) => a.number - b.number)
			.filter((line, index, sorted) => line.number !== sorted[index - 1]?.number),
	);
}
