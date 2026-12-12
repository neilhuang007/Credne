// Score a fixed query grid against independent line labels, without printing source or handoffs.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { search } from "./search.mjs";

const usage = "Usage: node evaluate.mjs NUMPY_DB RECAF_DB [--live] [--broker path] [--followups] [--proximity]";
export const revisions = {
	numpy: "0ecf7805870507d6c0bbfa97f529eb82741284d0",
	recaf: "70ebf93ced1e0a53979095325081576314e59b50",
};
const formatPath = "numpy/lib/_format_impl.py";
export const cases = [
	{
		id: "npy-header",
		corpus: "numpy",
		query: "Where does NumPy check the magic prefix of a .npy file and read its versioned header?",
		aliases: ["file signature"],
		path: formatPath,
		facets: { prefix: [243, 246], header: [634, 637] },
	},
	{
		id: "wrap-padding",
		corpus: "numpy",
		query: "Where does NumPy pad an array by taking values from the opposite edge?",
		aliases: ["circular padding"],
		path: "numpy/lib/_arraypad_impl.py",
		facets: { wrap: [446, 466, 924] },
	},
	{
		id: "preferences-json",
		corpus: "recaf",
		query: "Where does Recaf save user preferences to disk as JSON?",
		aliases: ["settings"],
		path: "recaf-core/src/main/java/software/coley/recaf/services/config/ConfigManager.java",
		facets: { write: [96, 97] },
	},
	{
		id: "workspace-undo",
		corpus: "recaf",
		query: "Where does Recaf undo the latest change to a workspace text file?",
		aliases: ["revert"],
		path: "recaf-core/src/main/java/software/coley/recaf/workspace/model/bundle/BasicBundle.java",
		facets: { restore: [142, 143, 147] },
	},
	{
		id: "read-magic-symbol",
		corpus: "numpy",
		query: "Where is read_magic defined?",
		aliases: [],
		path: formatPath,
		facets: { definition: [230] },
	},
	{
		id: "npy-slack-no-answer",
		corpus: "numpy",
		query: "Where does reading a .npy file header send a Slack notification?",
		aliases: [],
		facets: {},
	},
];

const followupCases = [
	{
		...cases[0],
		id: "followup-prefix",
		query: "Where does read_magic compare the prefix bytes to the expected magic prefix?",
		aliases: ["prefix"],
		file: formatPath,
		facets: { prefix: cases[0].facets.prefix },
	},
	{
		...cases[0],
		id: "followup-header",
		query: "How does _read_array_header determine the byte count and decode the header?",
		aliases: ["header length decode"],
		file: formatPath,
		facets: { header: cases[0].facets.header },
	},
	{
		...cases[1],
		id: "followup-wrap",
		query: "How are values copied to wrap padding at both ends of an array?",
		aliases: ["wrap"],
		file: cases[1].path,
	},
	{
		...cases[3],
		id: "followup-undo",
		query: "Where is a previous version restored by popping the edit history?",
		aliases: ["history stack pop previous"],
	},
];

function coverage(label, cards) {
	// A facet needs one of its labeled lines; sharing the file is not evidence.
	const facets = Object.entries(label.facets);
	if (facets.length === 0) return null;
	const covered = facets
		.filter(([, lines]) =>
			cards.some(
				({ path, start, end }) =>
					path.replaceAll("\\", "/") === label.path && lines.some((line) => start <= line && line <= end),
			),
		)
		.map(([facet]) => facet);
	return {
		covered: covered.length,
		total: facets.length,
		facets: covered,
		outcome: covered.length === facets.length ? "hit" : covered.length === 0 ? "miss" : "partial",
	};
}

function shortlistKey(shortlist) {
	return JSON.stringify(shortlist.map(({ id, path, start, end }) => [id, path, start, end]));
}

async function evaluate({ positionals: [numpy, recaf], values: { live, broker, followups, proximity } }) {
	const indexes = { numpy, recaf };
	const variants = !live
		? ["lexical"]
		: followups
			? ["lexical", "cookbook"]
			: ["lexical", "cookbook", "explore", "read-only"];
	for (const label of followups ? followupCases : cases) {
		const { id, corpus, query, aliases } = label;
		const rows = !followups && aliases.length ? [...variants, "literal"] : variants;
		let baseline;
		for (const variant of rows) {
			const literal = variant === "literal";
			const row = {
				case: id,
				corpus,
				labelRevision: revisions[corpus],
				query,
				variant,
				retrieval: proximity ? "proximity" : "words",
				file: label.file,
				aliases: literal ? [] : aliases,
			};
			const liveVariant = variant !== "lexical" && !literal;
			if (liveVariant && baseline === undefined) {
				console.log(JSON.stringify({ ...row, outcome: "error", error: { code: "NO_LEXICAL_BASELINE" } }));
				continue;
			}
			try {
				const { shortlist, ranked, handoff, metrics } = await search({
					index: indexes[corpus],
					query,
					aliases: row.aliases,
					variant: literal ? "lexical" : variant,
					broker,
					proximity,
					file: label.file,
				});
				const key = shortlistKey(shortlist);
				const top3 = ranked.slice(0, 3);
				Object.assign(row, {
					shortlistCount: shortlist.length,
					returnedCount: ranked.length,
					handoffBytes: Buffer.byteLength(handoff),
					metrics,
					top3: top3.map(({ path, start, end }) => ({ path, start, end })),
				});
				if (metrics.revision !== row.labelRevision) {
					row.error = { code: "INDEX_REVISION_MISMATCH" };
				} else if (liveVariant) {
					row.sameShortlist = key === baseline;
					if (!row.sameShortlist) row.error = { code: "SHORTLIST_MISMATCH" };
				}
				if (!row.error) {
					row.shortlistCoverage = coverage(label, shortlist);
					row.top3Coverage = coverage(label, top3);
					row.outcome = row.top3Coverage?.outcome ?? (ranked.length === 0 ? "abstained" : "false-positive");
					if (variant === "lexical") baseline = key;
				}
			} catch (error) {
				// Broker failures may embed response bodies; don't put their raw messages in the JSONL.
				row.error = { name: error?.name ?? "Error", code: error?.code ?? "SEARCH_FAILED" };
			}
			if (row.error) {
				row.outcome = "error";
				process.exitCode = 1;
			}
			console.log(JSON.stringify(row));
		}
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	let args;
	try {
		args = parseArgs({
			allowPositionals: true,
			options: {
				live: { type: "boolean" },
				followups: { type: "boolean" },
				proximity: { type: "boolean" },
				broker: { type: "string" },
			},
		});
		if (args.positionals.length !== 2 || (args.values.broker !== undefined && !args.values.broker)) {
			throw new Error("Expected two index paths and a nonempty --broker path if specified.");
		}
	} catch (error) {
		console.error(
			`${error.message}\n${usage}\nOffline is lexical only; literal rows repeat lexical without aliases. --followups runs only the post-hoc reformulations.`,
		);
		process.exitCode = 2;
	}
	if (args && !process.exitCode) await evaluate(args);
}
