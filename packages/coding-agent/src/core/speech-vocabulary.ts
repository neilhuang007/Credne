export function getSpeechVocabulary(lines: readonly string[], cursor: { line: number; col: number }) {
	const current = lines[cursor.line];
	const excerpts = [
		current.slice(Math.max(0, cursor.col - 256), cursor.col + 256),
		lines[cursor.line - 1]?.slice(-256),
		lines[cursor.line + 1]?.slice(0, 256),
	];
	const terms = new Set<string>();
	let hotwords = "";
	for (const excerpt of excerpts) {
		if (!excerpt) continue;
		for (const match of excerpt.matchAll(/`([^`\r\n]{1,64})`|(?:--|[\w@])[\w./:$-]*/gu)) {
			const term = match[1]?.trim() ?? match[0].replace(/[.:]+$/u, "");
			if (term.length > 64 || !/[a-z]/iu.test(term) || terms.has(term)) continue;
			if (!match[1] && !/(?:^--|[a-z][A-Z]|[A-Z]{2}|[_/.:-][\w-])/u.test(term)) continue;
			if (hotwords.length + term.length + 2 > 256) continue;
			terms.add(term);
			hotwords += (hotwords ? ", " : "") + term;
		}
	}

	const spellings = new Map<string, string | undefined>();
	for (const term of terms) {
		if (!/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/u.test(term)) continue;
		const spoken = term
			.replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2")
			.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
			.replaceAll("_", " ")
			.toLowerCase();
		if (spoken.includes(" ")) spellings.set(spoken, spellings.has(spoken) ? undefined : term);
	}
	const names = [...spellings.keys()].sort((left, right) => right.length - left.length);
	const pattern = names.length
		? new RegExp(
				`(\\b(?:function|method|class|variable|constant|interface|field|property|parameter|identifier)\\b[, :]+)(${names.join("|")})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}_])`,
				"giu",
			)
		: undefined;
	return {
		hotwords,
		terms: [...terms],
		restoreIdentifiers(text: string): string {
			return pattern
				? text.replace(pattern, (match: string, cue: string, spoken: string) => {
						const term = spellings.get(spoken.toLowerCase());
						return term ? cue + term : match;
					})
				: text;
		},
	};
}
