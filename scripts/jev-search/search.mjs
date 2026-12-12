import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildIndex, clip, readBlobs, terms } from "./index.mjs";
import { judge } from "./judge.mjs";

const stop = new Set(
	"a an and are as at be by can did do does for from how i in into is it of on or that the their these this to using what when where which with".split(
		" ",
	),
);
const variants = ["lexical", "cookbook", "explore", "read-only"];
const cardBudget = 1600;
const shortlistLimit = 12;
const existsThreshold = 0.5;
const relativeScoreFloor = 0.25;

/** Retrieve bounded, nonoverlapping lexical spans from an existing snapshot index. */
export function retrieve(db, phrases, file, { limit = shortlistLimit, proximity = false } = {}) {
	const bounds =
		file === undefined
			? []
			: Object.values(
					db
						.prepare("SELECT min(id), max(id) FROM spans WHERE file=(SELECT id FROM files WHERE path=?)")
						.get(file),
				);
	if (bounds.includes(null)) return [];
	const select = db.prepare(
		`SELECT rowid AS id FROM chunks WHERE chunks MATCH ? ${bounds.length ? "AND rowid BETWEEN ? AND ?" : ""} ORDER BY rank, rowid LIMIT 80`,
	);
	const fused = new Map();
	for (const [index, phrase] of phrases.entries()) {
		const sequence = terms(phrase);
		const words = [...new Set(sequence.filter((word) => !stop.has(word)))].slice(0, 32);
		if (!words.length) continue;
		const clauses = words.map((word) => `"${word}"`);
		if (proximity) {
			const pairs = new Set();
			for (let pos = 1; pos < sequence.length && pairs.size < 32; pos++) {
				const first = sequence[pos - 1];
				const second = sequence[pos];
				if (first !== second && words.includes(first) && words.includes(second)) {
					pairs.add(`NEAR("${first}" "${second}", 3)`);
				}
			}
			clauses.push(...pairs);
		}
		const results = select.all(clauses.join(" OR "), ...bounds);
		for (const [rank, { id }] of results.entries())
			fused.set(id, (fused.get(id) ?? 0) + (index === 0 ? 2 : 1) / (60 + rank + 1));
	}
	const lookup = db.prepare(
		`SELECT files.id AS fileId, files.path, files.oid, files.bytes, spans.start, spans.end FROM spans JOIN files ON spans.file=files.id WHERE spans.id=?`,
	);
	const selected = [];
	for (const [id] of [...fused].sort((left, right) => right[1] - left[1] || left[0] - right[0])) {
		const span = lookup.get(id);
		const sameFile = selected.filter((other) => other.path === span.path);
		if (
			(file === undefined && sameFile.length >= 3) ||
			sameFile.some((other) => other.start <= span.end && span.start <= other.end)
		)
			continue;
		selected.push({ ...span, id: `s${id}` });
		if (selected.length === limit) break;
	}
	return selected;
}

function attachText(repo, selected) {
	if (!selected.length) return [];
	const files = [...new Map(selected.map((span) => [span.oid, span])).values()];
	const blobs = readBlobs(repo, files);
	const contents = new Map(files.map((file, index) => [file.oid, blobs[index].toString("utf8").split(/\r?\n/)]));
	return selected.map(({ id, path, oid, bytes, start, end }) => ({
		id,
		path,
		bytes,
		start,
		end,
		text: contents
			.get(oid)
			.slice(start - 1, end)
			.map((line) => clip(line, 144))
			.join("\n"),
	}));
}

function present(revision, ordered, state, phrases) {
	const queryTerms = searchTerms(phrases);
	const rows = [`${state} @ ${revision}`];
	const ranked = [];
	for (const candidate of ordered) {
		const evidence = candidate.text.split("\n").map((line, offset) => ({
			line,
			offset,
			hits: new Set(terms(line).filter((word) => queryTerms.has(word))).size,
		}));
		evidence.sort((left, right) => right.hits - left.hits || Number(!left.line.trim()) - Number(!right.line.trim()));
		const { line, offset } = evidence[0];
		const card = `${JSON.stringify(candidate.path)}:${candidate.start}-${candidate.end} | ${candidate.start + offset}: ${JSON.stringify(clip(line.trim(), 144))}`;
		if (Buffer.byteLength([...rows, card].join("\n")) + 1 > cardBudget) continue;
		rows.push(card);
		ranked.push(candidate);
		if (ranked.length >= 3) break;
	}
	return { ranked, handoff: `${rows.join("\n")}\n` };
}

export function searchTerms(phrases) {
	return new Set(phrases.flatMap(terms).filter((word) => !stop.has(word)));
}

export function searchPhrases(query, aliases) {
	if (
		!query?.trim() ||
		Buffer.byteLength(query) > 800 ||
		aliases.length > 4 ||
		aliases.some((alias) => Buffer.byteLength(alias) > 160)
	)
		throw new Error("Use a 1–800 byte question and at most four aliases of up to 160 bytes");
	return [query, ...new Set(aliases.filter(Boolean))];
}

export async function search({ index, query, aliases = [], variant = "lexical", broker, file, proximity = false }) {
	const phrases = searchPhrases(query, aliases);
	if (!variants.includes(variant)) throw new Error(`Unknown variant: ${variant}`);
	const started = performance.now();
	const db = new DatabaseSync(index, { readOnly: true });
	let snapshot;
	let shortlist;
	try {
		snapshot = db.prepare("SELECT * FROM snapshot").get();
		shortlist = attachText(snapshot.repo, retrieve(db, phrases, file, { proximity }));
	} finally {
		db.close();
	}
	const lookupMs = Math.round(performance.now() - started);
	let judgment;
	let ordered = shortlist;
	let state = shortlist.length ? "lexical leads" : "no lexical candidates";
	if (shortlist.length && variant !== "lexical") {
		judgment = await judge({ query, candidates: shortlist, variant, broker });
		const supported = judgment.exists >= existsThreshold;
		const best = Math.max(...Object.values(judgment.scores));
		ordered = supported
			? shortlist
					.filter((entry) => judgment.scores[entry.id] >= best * relativeScoreFloor)
					.sort((left, right) => judgment.scores[right.id] - judgment.scores[left.id])
			: [];
		state = supported ? "ranked evidence leads" : "no evidence in shortlist";
	}
	const { ranked, handoff } = present(snapshot.revision, ordered, state, phrases);
	const returnedFileBytes = new Map(ranked.map((candidate) => [candidate.path, candidate.bytes]));
	const cardSpans = (candidates) => candidates.map(({ id, path, start, end }) => ({ id, path, start, end }));
	return {
		shortlist: cardSpans(shortlist),
		ranked: cardSpans(ranked),
		handoff,
		metrics: {
			revision: snapshot.revision,
			files: snapshot.files,
			windows: snapshot.chunks,
			retrieval: proximity ? "proximity" : "words",
			lookupMs,
			elapsedMs: Math.round(performance.now() - started),
			shortlistBytes: shortlist.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0),
			wholeFileBytes: [...returnedFileBytes.values()].reduce((total, bytes) => total + bytes, 0),
			handoffBytes: Buffer.byteLength(handoff),
			requests: judgment ? 1 : 0,
			requestBytes: judgment?.requestBytes ?? 0,
			model: judgment?.model,
			exists: judgment?.exists,
			usage: judgment?.usage,
		},
	};
}

function openSpan(index, reference) {
	const match = /^(.+):(\d+)-(\d+)$/.exec(reference);
	if (!match) throw new Error("Use path:start-end from a card, without surrounding quotes");
	const [, path, first, last] = match;
	const start = Number(first);
	const end = Number(last);
	if (!(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end - start < 40))
		throw new Error("Open 1–40 lines at a time");
	const db = new DatabaseSync(index, { readOnly: true });
	try {
		const { repo } = db.prepare("SELECT repo FROM snapshot").get();
		const entry = db.prepare("SELECT oid, bytes FROM files WHERE path=?").get(path);
		if (!entry) throw new Error("Path is not in the indexed snapshot");
		const [blob] = readBlobs(repo, [entry]);
		const lines = blob.toString("utf8").split(/\r?\n/);
		if (lines.at(-1) === "") lines.pop();
		if (end > lines.length) throw new Error("Range exceeds the file");
		return lines
			.slice(start - 1, end)
			.map((line, offset) => `${start + offset}: ${JSON.stringify(clip(line, 240))}`)
			.join("\n");
	} finally {
		db.close();
	}
}

const usage = `node search.mjs index REPO NEW_DB\nnode search.mjs search DB QUESTION [--alias WORDS] [--file INDEXED_PATH] [--proximity] [--variant lexical|cookbook|explore|read-only] [--broker DISCOVERY_FILE] [--stats]\nnode search.mjs open DB path:start-end\nIndex committed source in a new, private SQLite file. Uncommitted changes are not searched.\nSearch is local by default. --proximity also rewards neighboring query terms that occur with at most three indexed tokens between them. Non-lexical variants send up to twelve excerpts to TypeSafe using TYPESAFE_API_KEY or the named Credne broker. Use only on approved code.\nGive the main agent search stdout only. Use open for up to forty lines from the same commit; --stats writes metrics to stderr.`;

async function main() {
	const {
		positionals: [command, first, second, ...extra],
		values,
	} = parseArgs({
		allowPositionals: true,
		options: {
			alias: { type: "string", multiple: true },
			file: { type: "string" },
			proximity: { type: "boolean" },
			variant: { type: "string" },
			broker: { type: "string" },
			stats: { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(usage);
		return;
	}
	if (!first || !second || extra.length) throw new Error(usage);
	if (command === "index") console.log(JSON.stringify(await buildIndex(first, second)));
	else if (command === "open") console.log(openSpan(first, second));
	else if (command === "search") {
		const result = await search({
			index: first,
			query: second,
			aliases: values.alias,
			variant: values.variant,
			broker: values.broker,
			file: values.file,
			proximity: values.proximity,
		});
		process.stdout.write(result.handoff);
		if (values.stats) console.error(JSON.stringify(result.metrics));
	} else throw new Error(usage);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
