// Compare file-description sizes on a fixed local shortlist; no source leaves the machine without --allow-source.
import { parseArgs } from "node:util";
import { cases, revisions } from "./evaluate.mjs";
import { fileContextProfiles } from "./file-context-profiles.mjs";
import { prepareFileMaps, rankFileMaps } from "./rank-files.mjs";

const ui = "recaf-ui/src/main/java/software/coley/recaf/ui/control/";
const labels = [
	...cases.map(({ facets, ...label }) => ({
		...label,
		group: "previous",
		lines: Object.values(facets)
			.flat()
			.map((line) => [line, line]),
	})),
	{
		id: "masked-weight",
		corpus: "numpy",
		query: "When I take a weighted mean along an axis of a masked array, how do missing entries affect the result and the total weight?",
		path: "numpy/ma/extras.py",
		lines: [[646, 673]],
	},
	{
		id: "angle-jumps",
		corpus: "numpy",
		query: "Where does NumPy remove jumps in a sequence of angles that wraps every 360 degrees?",
		path: "numpy/lib/_function_base_impl.py",
		lines: [[1825, 1852]],
	},
	{
		id: "cursor-zoom",
		corpus: "recaf",
		query: "How does scrolling over an image zoom toward the mouse pointer instead of the center?",
		path: `${ui}PannableView.java`,
		lines: [
			[56, 60],
			[109, 111],
			[126, 141],
		],
	},
	{
		id: "path-filter",
		corpus: "recaf",
		query: "How does the workspace tree decide what stays visible when I type part of a path or toggle case sensitivity?",
		path: `${ui}tree/WorkspaceTreeFilterPane.java`,
		lines: [
			[37, 48],
			[67, 103],
		],
	},
	{
		id: "rotate-image-no-answer",
		corpus: "recaf",
		query: "Where is the image preview’s context-menu action to rotate the image 90 degrees clockwise?",
		lines: [],
	},
];

const breadthCases = [
	{
		id: "repeated-bin-edge",
		corpus: "numpy",
		query: "In a histogram of points with several coordinates, where is a sample counted if its coordinate is 2 and the last two bin edges on that axis are both 2?",
		path: "numpy/lib/_histograms_impl.py",
		lines: [
			[1027, 1031],
			[1039, 1053],
		],
	},
	{
		id: "uneven-pieces",
		corpus: "numpy",
		query: "If I divide a ten-element array into three nearly equal pieces, which piece gets the extra element?",
		path: "numpy/lib/_shape_base_impl.py",
		lines: [[787, 798]],
	},
	{
		id: "correlation",
		corpus: "numpy",
		query: "How does NumPy turn a covariance matrix into a correlation matrix, and what happens if rounding pushes a real-valued correlation above 1?",
		path: "numpy/lib/_function_base_impl.py",
		lines: [[3015, 3033]],
	},
	{
		id: "hex-dot",
		corpus: "recaf",
		query: "Where does the text column beside the hex bytes decide whether to show a character or a dot?",
		path: "recaf-ui/src/main/java/software/coley/recaf/ui/pane/editing/hex/HexUtil.java",
		lines: [
			[12, 25],
			[98, 106],
		],
	},
	{
		id: "cursor-brackets",
		corpus: "recaf",
		query: "When the cursor is between two brackets that belong to different matching pairs, which pair does the editor choose?",
		path: `${ui}richtext/bracket/SelectedBracketTracking.java`,
		lines: [[132, 142]],
	},
];

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			"allow-source": { type: "boolean" },
			"breadth-check": { type: "boolean" },
			broker: { type: "string" },
		},
	});
	if (positionals.length !== 2)
		throw new Error(
			"Usage: node evaluate-file-context.mjs NUMPY_DB RECAF_DB [--breadth-check] [--allow-source] [--broker DISCOVERY_FILE]",
		);
	const indexes = { numpy: positionals[0], recaf: positionals[1] };
	let runModel;
	const breadth = values["breadth-check"];
	for (const [offset, label] of (breadth ? breadthCases : labels).entries()) {
		const index = indexes[label.corpus];
		const input = { index, query: label.query, aliases: label.aliases };
		const prepared = prepareFileMaps({ ...input, wide: true });
		const normal = prepareFileMaps(input);
		if (prepared.revision !== revisions[label.corpus])
			throw new Error(`Unexpected index revision for ${label.corpus}`);
		const profiles = fileContextProfiles(index, prepared).filter(({ name }) => !breadth || name === "standard");
		const firstFour = Object.fromEntries(Object.entries(prepared.state.files).slice(0, 4));
		if (JSON.stringify(normal.state.files) !== JSON.stringify(firstFour))
			throw new Error("Default maps differ from the breadth control");
		profiles.push({ name: "standard-4", state: normal.state });
		const overlaps = (start, end) => label.lines.some(([first, last]) => start <= last && end >= first);
		for (let step = 0; step < profiles.length; step++) {
			const { name, state } = profiles[(offset + step) % profiles.length];
			const entries = name === "standard-4" ? normal.entries : prepared.entries;
			const lexical = entries.findIndex(({ path }) => path === label.path);
			const target = entries[lexical];
			const row = {
				case: label.id,
				group: breadth ? "breadth" : (label.group ?? "new"),
				corpus: label.corpus,
				revision: prepared.revision,
				variant: name,
				target: label.path ?? null,
				candidateIds: Object.keys(state.files),
				lexicalRank: lexical < 0 ? null : lexical + 1,
				stateBytes: Buffer.byteLength(JSON.stringify(state)),
			};
			if (target) {
				const map = state.files[target.id];
				row.mapTouchesLabel = [...(map.excerpts ?? []), ...(map.declarations ?? [])].some(({ line }) =>
					overlaps(line, line),
				);
			}
			if (values["allow-source"]) {
				const result = await rankFileMaps({ ...prepared, entries, state }, values.broker);
				const { ranked, metrics } = result;
				if (metrics.model && runModel && metrics.model !== runModel)
					throw new Error("Model changed during paired evaluation");
				runModel ??= metrics.model;
				const found = ranked.findIndex(({ path }) => path === label.path);
				if (
					ranked.length > 3 ||
					metrics.handoffBytes > 1600 ||
					metrics.stateBytes !== row.stateBytes ||
					metrics.requests !== Number(entries.length > 0)
				)
					throw new Error("File ranker exceeded the handoff/request contract");
				Object.assign(row, {
					outcome: result.outcome,
					paths: ranked.map(({ path }) => path),
					targetRank: found < 0 ? null : found + 1,
					anchorTouchesLabel: found < 0 ? null : overlaps(ranked[found].anchor.start, ranked[found].anchor.end),
					bestScore: metrics.bestNoul,
					model: metrics.model,
					requests: metrics.requests,
					inputTokens: metrics.usage?.input_tokens,
					outputTokens: metrics.usage?.output_tokens,
					requestBytes: metrics.requestBytes,
					handoffBytes: metrics.handoffBytes,
				});
			}
			console.log(JSON.stringify(row));
		}
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
